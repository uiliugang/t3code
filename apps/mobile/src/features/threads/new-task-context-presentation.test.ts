import { describe, expect, it } from "vite-plus/test";
import { isMsg, type Msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import {
  fillNewTaskWorkspaceBranch,
  filterNewTaskBranches,
  resolveNewTaskBranchLabel,
  resolveNewTaskBranchWorktreePath,
  resolveNewTaskLocalWorkspaceSelection,
  resolveNewTaskDraftWorkspace,
  resolveNewTaskWorkspaceSelection,
} from "./new-task-context-presentation";

describe("filterNewTaskBranches", () => {
  const branches = [
    { name: "main", isRemote: false },
    { name: "master", isRemote: false },
    { name: "lg/sync-upstream-fix-ui-bugs", isRemote: false },
    { name: "feature/main", isRemote: false },
    { name: "origin/main", isRemote: true, remoteName: "origin" },
    { name: "upstream/master", isRemote: true, remoteName: "upstream" },
    { name: "team/origin/main", isRemote: true, remoteName: "team/origin" },
    { name: "origin/feature/main", isRemote: true, remoteName: "origin" },
  ];

  it.each([
    {
      mainBranchOnly: true,
      query: "",
      expected: ["main", "master", "origin/main", "upstream/master", "team/origin/main"],
    },
    {
      mainBranchOnly: true,
      query: "main",
      expected: ["main", "origin/main", "team/origin/main"],
    },
    { mainBranchOnly: true, query: "lg/", expected: [] },
    {
      mainBranchOnly: false,
      query: "lg/",
      expected: ["lg/sync-upstream-fix-ui-bugs"],
    },
  ])("filters paged refs for mainBranchOnly=$mainBranchOnly and query=$query", (input) => {
    expect(
      filterNewTaskBranches(branches, input.query, input.mainBranchOnly).map(
        (branch) => branch.name,
      ),
    ).toEqual(input.expected);
  });
});

it.each([
  { mainBranchOnly: true, mode: "worktree", branch: "feature/a", expected: "team/origin/main" },
  {
    mainBranchOnly: true,
    mode: "worktree",
    branch: "release",
    presetApplied: true,
    expected: "release",
  },
  { mainBranchOnly: false, mode: "worktree", branch: "feature/a", expected: "feature/a" },
  { mainBranchOnly: true, mode: "local", branch: "feature/a", expected: "feature/a" },
  { mainBranchOnly: true, mode: "worktree", branch: "master", expected: "master" },
] as const)("resolves restricted draft branches: $mode/$branch/$mainBranchOnly", (input) => {
  expect(
    resolveNewTaskDraftWorkspace({
      selection: { mode: input.mode, branch: input.branch, worktreePath: null },
      canChooseWorkspace: true,
      defaultMode: "worktree",
      defaultModeSettled: true,
      isGitRepo: true,
      branches: [
        { name: "feature/a", current: true, isDefault: false },
        { name: "master", current: false, isDefault: false },
        {
          name: "team/origin/main",
          current: false,
          isDefault: true,
          isRemote: true,
          remoteName: "team/origin",
        },
      ],
      projectCwd: "/repo",
      mainBranchOnly: input.mainBranchOnly,
      presetApplied: "presetApplied" in input && input.presetApplied,
    }),
  ).toMatchObject({ mode: input.mode, branch: input.expected });
});

it("keeps allowed per-root bases when a non-Git container has no refs", () => {
  const selection = {
    mode: "worktree" as const,
    branch: "main",
    worktreePath: null,
    baseRefByRootId: { api: "main", docs: "master" },
  };
  expect(
    resolveNewTaskDraftWorkspace({
      selection,
      canChooseWorkspace: true,
      defaultMode: "local",
      defaultModeSettled: true,
      isGitRepo: false,
      multiRoot: true,
      branches: [],
      projectCwd: "/container",
      mainBranchOnly: true,
    }),
  ).toEqual(selection);
});

it.each(["release", "main"])(
  "drops restored per-root refs prohibited by a new main-only policy with base %s",
  (branch) => {
    const workspace = resolveNewTaskDraftWorkspace({
      selection: {
        mode: "worktree",
        branch,
        worktreePath: null,
        baseRefByRootId: { api: "main", docs: "release" },
      },
      canChooseWorkspace: true,
      defaultMode: "worktree",
      defaultModeSettled: true,
      isGitRepo: true,
      branches: [{ name: "main", current: true, isDefault: true }],
      projectCwd: "/repo",
      mainBranchOnly: true,
    });
    expect(workspace.branch).toBe("main");
    expect(workspace.baseRefByRootId).toBeUndefined();
  },
);

describe("resolveNewTaskWorkspaceSelection", () => {
  const fallback = { mode: "worktree", branch: null, worktreePath: null } as const;

  it("falls back to the current checkout when a non-git project defaults to worktree", () => {
    expect(
      resolveNewTaskWorkspaceSelection({ selection: undefined, fallback, isGitRepo: false }),
    ).toEqual({ mode: "local", branch: null, worktreePath: null });
  });

  it.each(["local", "worktree"] as const)(
    "clears stale %s selections for non-git projects",
    (mode) => {
      expect(
        resolveNewTaskWorkspaceSelection({
          selection: {
            mode,
            branch: "main",
            worktreePath: "/old-worktree",
            startFromOrigin: true,
            pullRequestReference: "https://github.com/acme/repo/pull/123",
          },
          fallback,
          isGitRepo: false,
        }),
      ).toEqual({ mode: "local", branch: null, worktreePath: null });
    },
  );

  it("keeps a worktree of tracked repositories for a non-git project folder", () => {
    expect(
      resolveNewTaskWorkspaceSelection({
        selection: {
          mode: "worktree",
          branch: "main",
          worktreePath: null,
          startFromOrigin: true,
          repositories: ["/workspace/api"],
        },
        fallback,
        isGitRepo: false,
        tracksGitRepositories: true,
      }),
    ).toEqual({
      mode: "worktree",
      branch: null,
      worktreePath: null,
      repositories: ["/workspace/api"],
    });
    expect(
      resolveNewTaskWorkspaceSelection({
        selection: undefined,
        fallback,
        isGitRepo: false,
        tracksGitRepositories: true,
      }),
    ).toEqual(fallback);
  });

  // regression: #21404 use current checkout for non-git projects
  it("preserves the selection and defaults for git projects", () => {
    const selection = { mode: "local", branch: "feature", worktreePath: "/worktree" } as const;
    expect(resolveNewTaskWorkspaceSelection({ selection, fallback, isGitRepo: true })).toBe(
      selection,
    );
    expect(
      resolveNewTaskWorkspaceSelection({ selection: undefined, fallback, isGitRepo: true }),
    ).toBe(fallback);
  });
});

describe("resolveNewTaskBranchLabel", () => {
  it.each(["Choose branch", "feature/{branch}", "分支/中文"])(
    "keeps the branch name unchanged while translating its source label (%s)",
    (branchName) => {
      const resolve = ((message: string | Msg) =>
        `来源：${isMsg(message) ? (message.values.branchName ?? "选择分支") : "选择分支"}`) as MessageResolver;
      expect(
        resolveNewTaskBranchLabel(
          { branchName, startFromOrigin: false, workspaceMode: "local" },
          resolve,
        ),
      ).toBe(branchName);
      expect(
        resolveNewTaskBranchLabel(
          { branchName, startFromOrigin: false, workspaceMode: "worktree" },
          resolve,
        ),
      ).toBe(`来源：${branchName}`);
    },
  );
  it.each([
    ["https://github.com/acme/repo/pull/123", "From PR #123"],
    ["https://gitlab.com/acme/repo/-/merge_requests/123", "From MR #123"],
  ])("names the change request a worktree starts from (%s)", (pullRequestReference, label) => {
    expect(
      resolveNewTaskBranchLabel({
        branchName: null,
        startFromOrigin: false,
        workspaceMode: "worktree",
        pullRequestReference,
      }),
    ).toBe(label);
  });
});

describe("resolveNewTaskLocalWorkspaceSelection", () => {
  it("waits for refs instead of carrying a worktree base into Current checkout", () => {
    expect(
      resolveNewTaskLocalWorkspaceSelection({
        branches: [],
      }),
    ).toEqual({
      branch: null,
      worktreePath: null,
      awaitsCurrentBranch: true,
    });
  });

  it("keeps worktreePath null so a subfolder project starts in its own checkout", () => {
    expect(
      resolveNewTaskLocalWorkspaceSelection({
        branches: [
          { name: "feature/split", current: true },
          { name: "main", current: false },
        ],
      }),
    ).toEqual({
      branch: "feature/split",
      worktreePath: null,
      awaitsCurrentBranch: false,
    });
  });
});

describe("resolveNewTaskBranchWorktreePath", () => {
  it("does not reuse an existing worktree while creating a new one", () => {
    expect(
      resolveNewTaskBranchWorktreePath({
        workspaceMode: "worktree",
        projectCwd: "/repo",
        branchWorktreePath: "/repo/.t3/worktrees/feature",
      }),
    ).toBeNull();
  });
});

describe("fillNewTaskWorkspaceBranch", () => {
  const branches = [
    { name: "origin/main", current: false, isDefault: true, isRemote: true },
    { name: "feature", current: true, isDefault: false, worktreePath: "/repo" },
  ];
  const base = {
    branches,
    projectCwd: "/repo/packages/app",
    worktreeDefaultSettled: true,
  };

  it("bases a new worktree on the default branch, even when only the remote has it", () => {
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { mode: "worktree", branch: null, worktreePath: null },
      }),
    ).toEqual({ mode: "worktree", branch: "origin/main", worktreePath: null });
  });

  it("follows the project's own checkout only for a local selection the user just chose", () => {
    const selection = { mode: "local", branch: null, worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { ...selection, followsCurrentCheckout: true },
      }),
    ).toEqual({
      mode: "local",
      branch: "feature",
      worktreePath: null,
      followsCurrentCheckout: true,
    });
  });

  it("keeps an explicit branch", () => {
    const selection = { mode: "worktree", branch: "release", worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
  });
});

describe("filterNewTaskBranches", () => {
  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterNewTaskBranches([{ name: "feature/ΟΣΑ" }], query)).toEqual([
        { name: "feature/ΟΣΑ" },
      ]);
    }
  });
});
