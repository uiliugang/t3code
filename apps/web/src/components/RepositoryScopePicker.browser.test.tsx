import "~/index.css";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { deriveMergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  SourceControlProviderKind,
  TagId,
  WorkspaceRootId,
  type TagEntity,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { RepositoryScopePicker } from "./RepositoryScopePicker";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const TAG_A = TagId.make("11111111-1111-4111-8111-111111111111");
const TAG_B = TagId.make("22222222-2222-4222-8222-222222222222");
const NOW = IsoDateTime.make("2026-12-24T00:00:00.000Z");

const TAGS: TagEntity[] = [
  {
    id: TAG_A,
    name: "Beidou",
    normalizedName: "beidou",
    color: "blue",
    sortOrder: 0,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_A,
    deletedAt: null,
    mergedIntoTagId: null,
  },
  {
    id: TAG_B,
    name: "Bank",
    normalizedName: "bank",
    color: "emerald",
    sortOrder: 1,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_A,
    deletedAt: null,
    mergedIntoTagId: null,
  },
];

const tagRegistry = deriveMergedTagRegistry([
  {
    tags: TAGS,
    repositoryTags: [
      {
        repositoryKey: "repo:beidou-fe",
        tagId: TAG_A,
        updatedAt: NOW,
        updatedByEnvironmentId: ENV_A,
        deletedAt: null,
      },
      {
        repositoryKey: "repo:bank-api",
        tagId: TAG_B,
        updatedAt: NOW,
        updatedByEnvironmentId: ENV_A,
        deletedAt: null,
      },
      {
        repositoryKey: "repo:only-b",
        tagId: TAG_B,
        updatedAt: NOW,
        updatedByEnvironmentId: ENV_B,
        deletedAt: null,
      },
    ],
  },
]);

function makeProject(input: {
  id: ProjectId;
  environmentId: EnvironmentId;
  title: string;
  workspaceRoot: string;
  canonicalKey?: string;
  isScratch?: true;
  workspaceConfig?: EnvironmentProject["workspaceConfig"];
}): EnvironmentProject {
  return {
    id: input.id,
    environmentId: input.environmentId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    repositoryIdentity: input.canonicalKey
      ? {
          canonicalKey: input.canonicalKey,
          locator: { source: "git-remote", remoteName: "origin", remoteUrl: input.canonicalKey },
          name: input.title,
          provider: SourceControlProviderKind.make("github"),
          displayName: input.title,
          rootPath: input.workspaceRoot,
        }
      : null,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    ...(input.isScratch ? { isScratch: true } : {}),
    ...(input.workspaceConfig ? { workspaceConfig: input.workspaceConfig } : {}),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const SCRATCH_A = makeProject({
  id: ProjectId.make("scratch-a"),
  environmentId: ENV_A,
  title: "No project",
  workspaceRoot: "/scratch",
  isScratch: true,
});

const REPO_BEIDOU = makeProject({
  id: ProjectId.make("proj-beidou"),
  environmentId: ENV_A,
  title: "beidou-fe",
  workspaceRoot: "/work/beidou-fe",
  canonicalKey: "repo:beidou-fe",
});

const REPO_BANK = makeProject({
  id: ProjectId.make("proj-bank"),
  environmentId: ENV_A,
  title: "bank-api",
  workspaceRoot: "/work/bank-api",
  canonicalKey: "repo:bank-api",
});

const REPO_ONLY_B = makeProject({
  id: ProjectId.make("proj-only-b"),
  environmentId: ENV_B,
  title: "only-b",
  workspaceRoot: "/work/only-b",
  canonicalKey: "repo:only-b",
});

const LEGACY_COMBO = makeProject({
  id: ProjectId.make("proj-combo"),
  environmentId: ENV_A,
  title: "DCIM前后端",
  workspaceRoot: "/work/workspaces/projects/proj-combo",
  workspaceConfig: {
    version: 1,
    roots: [
      {
        id: WorkspaceRootId.make("r1"),
        alias: "fe",
        sourcePath: "/work/beidou-fe",
        description: "",
        defaultSelected: true,
        accessIntent: "write",
      },
      {
        id: WorkspaceRootId.make("r2"),
        alias: "api",
        sourcePath: "/work/bank-api",
        description: "",
        defaultSelected: true,
        accessIntent: "write",
      },
    ],
  },
});

const ENV_LABELS = new Map<EnvironmentId, string>([
  [ENV_A, "GM5pro"],
  [ENV_B, "GM3Pro"],
]);

describe("RepositoryScopePicker", () => {
  it("hides legacy multi-root projects, prevents locking #tagA when selecting repos across tags, and disables incompatible envs", async () => {
    const onConfirm = vi.fn();
    await using screen = await render(
      <RepositoryScopePicker
        open
        onOpenChange={() => {}}
        initialTagFilter={TAG_A}
        projects={[SCRATCH_A, REPO_BEIDOU, REPO_BANK, REPO_ONLY_B, LEGACY_COMBO]}
        environmentLabelsById={ENV_LABELS}
        tagRegistry={tagRegistry}
        onConfirm={onConfirm}
      />,
    );

    await expect.element(page.getByText("beidou-fe")).toBeVisible();
    await expect.element(page.getByText("DCIM前后端")).not.toBeInTheDocument();
    await expect.element(page.getByText("bank-api")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Show all repositories" }));
    await expect.element(page.getByText("bank-api")).toBeVisible();
    await expect.element(page.getByText("only-b")).toBeVisible();
    await expect.element(page.getByText("DCIM前后端")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("option", { name: /beidou-fe/ }));
    const onlyBRow = page.getByRole("option", { name: /only-b/ });
    await expect.element(onlyBRow).toHaveAttribute("aria-disabled", "true");
    await expect.element(page.getByTestId("repository-picker-disabled-reason")).toBeVisible();

    await userEvent.click(page.getByRole("option", { name: /bank-api/ }));
    await userEvent.click(page.getByRole("button", { name: "Start with 2 repositories" }));

    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
      projectRef: { environmentId: ENV_A, projectId: REPO_BANK.id },
      selectedProjectIds: [REPO_BANK.id, REPO_BEIDOU.id],
      initialScratchTagIds: null,
    });
    void screen;
  });

  it("pre-fills initialScratchTagIds when starting with 0 repositories from #tagA +", async () => {
    const onConfirm = vi.fn();
    await using screen = await render(
      <RepositoryScopePicker
        open
        onOpenChange={() => {}}
        initialTagFilter={TAG_A}
        projects={[SCRATCH_A, REPO_BEIDOU]}
        environmentLabelsById={ENV_LABELS}
        tagRegistry={tagRegistry}
        onConfirm={onConfirm}
      />,
    );

    await userEvent.click(page.getByRole("button", { name: "Start in #Beidou (No repo)" }));

    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
      projectRef: { environmentId: ENV_A, projectId: SCRATCH_A.id },
      selectedProjectIds: null,
      initialScratchTagIds: [TAG_A],
    });
    void screen;
  });

  it("never falls back to another environment's scratch project when targeting an environment without scratch", async () => {
    const onConfirm = vi.fn();
    await using screen = await render(
      <RepositoryScopePicker
        open
        onOpenChange={() => {}}
        initialTagFilter={null}
        projects={[SCRATCH_A, REPO_BEIDOU, REPO_ONLY_B]}
        environmentLabelsById={ENV_LABELS}
        tagRegistry={tagRegistry}
        initialEnvironmentScope={ENV_B}
        onConfirm={onConfirm}
      />,
    );

    // ENV_A has SCRATCH_A, but ENV_B has neither a scratch project nor a scratch root configured.
    await expect.element(page.getByTestId("repository-picker-scratch-unavailable")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Start without repository" }))
      .toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();
    void screen;
  });

  it("defaults to currentEnvironmentId, sorts current environment first, and switches to remote or all environments", async () => {
    const onConfirm = vi.fn();
    const reversedLabels = new Map<EnvironmentId, string>([
      [ENV_B, "GM3Pro"],
      [ENV_A, "GM5pro"],
    ]);
    await using screen = await render(
      <RepositoryScopePicker
        open
        onOpenChange={() => {}}
        initialTagFilter={null}
        currentEnvironmentId={ENV_A}
        projects={[SCRATCH_A, REPO_ONLY_B, REPO_BEIDOU]}
        environmentLabelsById={reversedLabels}
        tagRegistry={tagRegistry}
        onConfirm={onConfirm}
      />,
    );

    const envOptions = page.getByTestId("repository-picker-env-option").elements();
    expect(envOptions.map((el) => el.getAttribute("data-environment-id"))).toEqual([
      ENV_A,
      ENV_B,
      "all",
    ]);
    await expect
      .element(page.getByRole("radio", { name: /GM5pro/ }))
      .toHaveAttribute("aria-checked", "true");
    await expect.element(page.getByText("beidou-fe")).toBeVisible();
    await expect.element(page.getByText("only-b")).not.toBeInTheDocument();

    // Switching to "All environments" puts current-environment repositories above remote-only ones.
    await userEvent.click(page.getByRole("radio", { name: "All environments" }));
    const rowsInAll = page.getByTestId("repository-picker-row").elements();
    expect(rowsInAll.map((el) => el.getAttribute("data-repository-key"))).toEqual([
      "repo:beidou-fe",
      "repo:only-b",
    ]);

    // Switching to the remote environment shows the remote indicator and only remote repositories.
    await userEvent.click(page.getByRole("radio", { name: /GM3Pro/ }));
    await expect.element(page.getByTestId("repository-picker-remote-indicator")).toBeVisible();
    await expect.element(page.getByText("only-b")).toBeVisible();
    await expect.element(page.getByText("beidou-fe")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("option", { name: /only-b/ }));
    await userEvent.click(page.getByRole("button", { name: "Start in only-b" }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({
      projectRef: { environmentId: ENV_B, projectId: REPO_ONLY_B.id },
      selectedProjectIds: null,
      initialScratchTagIds: null,
    });
    void screen;
  });
});
