import "~/index.css";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { deriveMergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  SourceControlProviderKind,
  TagId,
  TrimmedNonEmptyString,
  WorkspaceRootId,
  type TagEntity,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TagsAndRepositoriesSettings } from "./TagsAndRepositoriesSettings";

const ENV_A = EnvironmentId.make("env-a");
const TAG_A = TagId.make("11111111-1111-4111-8111-111111111111");
const TAG_B = TagId.make("22222222-2222-4222-8222-222222222222");
const NOW = IsoDateTime.make("2026-12-24T00:00:00.000Z");
const LAST_SELECTION = {
  environmentId: ENV_A,
  repositoryKeys: [TrimmedNonEmptyString.make("repo:beidou-fe")],
};

const TAGS: TagEntity[] = [
  {
    id: TAG_A,
    name: "Beidou",
    normalizedName: "beidou",
    draftScopeDefault: {
      mode: "auto",
      rememberLastSelection: true,
      lastSelection: LAST_SELECTION,
    },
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
    name: "T3code",
    normalizedName: "t3code",
    color: "emerald",
    sortOrder: 1,
    pinnedAt: NOW,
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
    ],
  },
]);

const SINGLE_REPO: EnvironmentProject = {
  id: ProjectId.make("proj-1"),
  environmentId: ENV_A,
  title: "beidou-fe",
  workspaceRoot: "/work/beidou-fe",
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  repositoryIdentity: {
    canonicalKey: "repo:beidou-fe",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "repo:beidou-fe" },
    name: "beidou-fe",
    provider: SourceControlProviderKind.make("github"),
    displayName: "beidou-fe",
    rootPath: "/work/beidou-fe",
  },
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
};

const LEGACY_COMBO: EnvironmentProject = {
  ...SINGLE_REPO,
  id: ProjectId.make("proj-combo"),
  title: "DCIM前后端",
  workspaceRoot: "/work/combo",
  repositoryIdentity: null,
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
        sourcePath: "/work/beidou-api",
        description: "",
        defaultSelected: true,
        accessIntent: "write",
      },
    ],
  },
};

describe("TagsAndRepositoriesSettings", () => {
  it("renders tags, hides multi-root projects, and dispatches CRUD and repository binding actions", async () => {
    const actions = {
      createTag: vi.fn(async () => AsyncResult.success({})),
      updateTag: vi.fn(async () => AsyncResult.success({})),
      deleteTag: vi.fn(async () => AsyncResult.success({})),
      setRepositoryTags: vi.fn(async () => AsyncResult.success({})),
      reorderTags: vi.fn(async () => AsyncResult.success({})),
      setScratchThreadTags: vi.fn(async () => AsyncResult.success({})),
    } as unknown as NonNullable<
      NonNullable<Parameters<typeof TagsAndRepositoriesSettings>[0]>["actions"]
    >;

    await using screen = await render(
      <TagsAndRepositoriesSettings
        tagRegistry={tagRegistry}
        actions={actions}
        projects={[SINGLE_REPO, LEGACY_COMBO]}
        environments={[{ environmentId: ENV_A, label: "GM5pro" }]}
        confirmDelete={async () => true}
      />,
    );

    await expect.element(page.getByText("Beidou").first()).toBeVisible();
    await expect.element(page.getByText("T3code").first()).toBeVisible();
    await expect.element(page.getByText("beidou-fe", { exact: true })).toBeVisible();
    await expect.element(page.getByText("DCIM前后端")).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Pin #Beidou" }));
    expect(actions.updateTag).toHaveBeenCalledWith(
      expect.objectContaining({ id: TAG_A, pinnedAt: expect.any(String) }),
    );

    await userEvent.click(page.getByRole("button", { name: "Move #Beidou down" }));
    expect(actions.reorderTags).toHaveBeenCalledWith({
      orderedTagIds: [TAG_B, TAG_A],
    });

    const t3codeBindingButtons = page.getByRole("button", { name: "T3code", exact: true });
    await userEvent.click(t3codeBindingButtons.first());
    expect(actions.setRepositoryTags).toHaveBeenCalledWith({
      repositoryKey: "repo:beidou-fe",
      tagIds: [TAG_A, TAG_B],
    });

    await userEvent.click(page.getByRole("button", { name: "Delete #Beidou" }));
    expect(actions.deleteTag).toHaveBeenCalledWith({ id: TAG_A });

    await userEvent.click(page.getByRole("button", { name: "New tag" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Tag name" }), "Ops");
    await userEvent.click(page.getByRole("radio", { name: "Violet" }));
    await userEvent.click(page.getByRole("radio", { name: "Terminal" }));
    await userEvent.click(page.getByRole("button", { name: "Create" }));
    expect(actions.createTag).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Ops", color: "violet", icon: "terminal", sortOrder: 2 }),
    );

    const dialog = page.getByRole("dialog");
    const save = page.getByRole("button", { name: "Save", exact: true });
    await userEvent.click(page.getByRole("button", { name: "Edit #Beidou" }));
    await expect.element(dialog.getByText("GM5pro")).toBeVisible();
    await expect.element(dialog.getByText("beidou-fe")).toBeVisible();
    await expect
      .element(page.getByTestId("tag-edit-preferred-env-trigger"))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Clear last selection" }));
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));

    await userEvent.click(page.getByRole("button", { name: "Edit #Beidou" }));
    await userEvent.click(page.getByRole("button", { name: "Fixed preferences" }));
    await userEvent.click(page.getByRole("radio", { name: "Rose" }));
    await userEvent.click(page.getByRole("radio", { name: "Compass" }));
    await userEvent.click(page.getByTestId("tag-edit-preferred-env-trigger"));
    await userEvent.click(page.getByRole("option", { name: "GM5pro" }));
    await userEvent.click(
      page.getByTestId("tag-edit-default-repos").getByRole("option", { name: /beidou-fe/ }),
    );
    await userEvent.click(save);
    expect(actions.updateTag).toHaveBeenCalledWith(
      expect.objectContaining({
        id: TAG_A,
        color: "rose",
        icon: "compass",
        draftScopeDefault: {
          mode: "auto",
          preferredEnvironmentId: ENV_A,
          repositoryKeys: ["repo:beidou-fe"],
          lastSelection: LAST_SELECTION,
        },
      }),
    );

    await userEvent.click(page.getByRole("button", { name: "Edit #Beidou" }));
    await userEvent.click(page.getByRole("button", { name: "Clear last selection" }));
    await userEvent.click(page.getByTestId("tag-edit-default-scope-trigger"));
    await userEvent.click(page.getByRole("option", { name: "Specific repositories" }));
    await userEvent.click(page.getByRole("button", { name: "Fixed preferences" }));
    await expect.element(save).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Remember last selection" }));
    await userEvent.click(save);
    expect(actions.updateTag).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: TAG_A,
        draftScopeDefault: {
          mode: "repositories",
          repositoryKeys: [],
          rememberLastSelection: true,
        },
      }),
    );
    void screen;
  });
});
