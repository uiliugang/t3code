import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../../../lib/useUiTranslation", async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

const checkout = vi.hoisted(() => ({
  projectRoot: "",
  worktreePath: null as string | null,
  branches: [] as Array<{ name: string; worktreePath: string | null; current?: boolean }>,
  switchBranch: vi.fn(async (_branch: string, _worktreePath: string | null) => null),
}));

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => {},
  useNavigation: () => ({}),
}));
vi.mock("../../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../../components/ui/FitSheet", () => ({
  FitSheet: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../../components/ui/FormSection", () => ({
  FormSection: () => null,
  FormField: () => null,
}));
vi.mock("../../../components/ui/ListSection", () => ({
  ListSection: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: (props: {
    label: string;
    description: string;
    disabled: boolean;
    onPress: () => void;
  }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      <span>{props.label}</span>
      <span>{props.description}</span>
    </button>
  ),
}));
vi.mock("./gitSheetComponents", () => ({ SheetActionButton: () => null }));
vi.mock("../../../state/entities", () => ({}));
vi.mock("../../../state/threads", () => ({}));
vi.mock("../../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: { environmentId: "environment-1", worktreePath: checkout.worktreePath },
    selectedThreadProject: { workspaceRoot: checkout.projectRoot },
  }),
}));
vi.mock("../../../state/use-thread-detail", () => ({
  useSelectedThreadWorktreePath: () => checkout.worktreePath,
}));
vi.mock("../../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({
    selectedThreadCwd: checkout.worktreePath ?? checkout.projectRoot,
  }),
}));
vi.mock("../../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({
    selectedThreadBranches: checkout.branches,
    gitOperationLabel: null,
  }),
}));
vi.mock("../../../state/queries", () => ({
  usePaginatedBranches: () => ({ data: null, refs: [], isPending: false }),
}));
vi.mock("../../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({
    canChangeThreadBranch: true,
    onCheckoutSelectedThreadBranch: checkout.switchBranch,
  }),
}));
vi.mock("../../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../../../state/vcs", () => ({ vcsEnvironment: { branch: () => null } }));

import { GitBranchesSheet } from "./GitBranchesSheet";

vi.mock("../use-new-task-project-defaults", () => ({
  useNewTaskProjectDefaults: () => ({
    projectSettings: { settings: { newWorktreesMainBranchOnly: false } },
  }),
}));
vi.mock("../../../state/use-thread-repository", () => ({
  useThreadRepository: () => ({ selectionTarget: undefined }),
}));

it("recognizes both the main checkout and a linked worktree as this thread's checkout", () => {
  const directory = "/repo";
  const linked = "/repo-linked";
  checkout.projectRoot = directory;
  checkout.branches = [
    { name: "feature/available", worktreePath: null },
    { name: "feature/linked", worktreePath: linked },
    { name: "main", worktreePath: directory },
  ];
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const rows = () => {
    act(() => {
      root.render(
        <GitBranchesSheet
          route={{ params: { environmentId: "environment-1", threadId: "thread-1" } }}
        />,
      );
    });
    return [...container.querySelectorAll("button")].map((button) => ({
      name: button.querySelectorAll("span")[0]?.textContent,
      subtitle: button.querySelectorAll("span")[1]?.textContent,
      disabled: button.disabled,
    }));
  };
  try {
    checkout.worktreePath = null;
    expect(rows()).toEqual([
      { name: "feature/available", subtitle: "Local branch", disabled: false },
      { name: "feature/linked", subtitle: "Checked out in another worktree", disabled: false },
      { name: "main", subtitle: "Checked out in this thread", disabled: false },
    ]);

    checkout.worktreePath = linked;
    expect(rows()).toEqual([
      { name: "feature/available", subtitle: "Local branch", disabled: false },
      { name: "feature/linked", subtitle: "Checked out in this thread", disabled: false },
      { name: "main", subtitle: "Checked out in another worktree", disabled: false },
    ]);
  } finally {
    act(() => root.unmount());
  }
});

it("switches to another checkout when the project opens a repository subdirectory", async () => {
  checkout.projectRoot = "/repo/packages/app";
  checkout.worktreePath = null;
  checkout.branches = [
    { name: "main", worktreePath: "/repo", current: true },
    { name: "feature/linked", worktreePath: "/repo-linked" },
  ];
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        <GitBranchesSheet
          route={{ params: { environmentId: "environment-1", threadId: "thread-1" } }}
        />,
      );
    });
    expect(
      [...container.querySelectorAll("button")].map((button) => ({
        name: button.querySelectorAll("span")[0]?.textContent,
        subtitle: button.querySelectorAll("span")[1]?.textContent,
        disabled: button.disabled,
      })),
    ).toEqual([
      { name: "main", subtitle: "Checked out in this thread", disabled: false },
      { name: "feature/linked", subtitle: "Checked out in another worktree", disabled: false },
    ]);
    await act(async () => container.querySelectorAll("button")[1]!.click());
    expect(checkout.switchBranch).toHaveBeenCalledWith("feature/linked", "/repo-linked");
  } finally {
    act(() => root.unmount());
  }
});
