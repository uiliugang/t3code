import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveMergedTagRegistry,
  type MergedTagRegistry,
} from "@t3tools/client-runtime/state/tags";
import {
  IsoDateTime,
  ProjectId,
  SourceControlProviderKind,
  TagId,
  WorkspaceRootId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { useSyncExternalStore } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const tagRegistryOverride = vi.hoisted(() => {
  let current: MergedTagRegistry | null = null;
  const listeners = new Set<() => void>();
  return {
    get current() {
      return current;
    },
    set current(next: MergedTagRegistry | null) {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

vi.mock("~/state/tags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/tags")>();
  return {
    ...actual,
    useMergedTagRegistry: () => {
      const override = useSyncExternalStore(
        tagRegistryOverride.subscribe,
        () => tagRegistryOverride.current,
      );
      const live = actual.useMergedTagRegistry();
      return override ?? live;
    },
  };
});

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { openCommandPalette } from "~/commandPaletteBus";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("starting without a project moves focus to the newly mounted No project trigger", async () => {
  const scratchProjectId = ProjectId.make("project-scratch");
  using _environment = installFakeEnvironment([], {
    capabilities: { multiRepositoryWorkspaces: true },
    extraProjects: [{ id: scratchProjectId, title: "scratch" }],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchProjectId }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const emptyDraft = DraftId.make("draft-scratch-focus-empty");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), emptyDraft);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${emptyDraft}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  const startScratchButton = page.getByRole("button", { name: "or start without a project" });
  await expect.element(startScratchButton).toBeVisible();
  startScratchButton.element().focus();
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }))
    .toBeVisible();
  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toBe("No project");
    expect(document.activeElement).toBe(trigger);
  });
  await expect.element(page.getByRole("button", { name: "No project" })).toHaveFocus();
});

it("lays a right-to-left project name out right to left in the project tooltip", async () => {
  const rtlProjectId = ProjectId.make("project-rtl");
  const projectTitle = "مشروع لوحة التحكم الرئيسية (النسخة 2)";
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: rtlProjectId, title: projectTitle }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-rtl-project-tooltip");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, rtlProjectId), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const trigger = page.getByRole("button", { name: projectTitle });
  await expect.element(trigger).toBeVisible();
  await trigger.hover();

  const tooltip = page.getByText(projectTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(tooltip.element().closest("[data-slot='tooltip-popup']")).not.toBeNull();
  });
  expect(tooltip.element().closest("[dir]")?.getAttribute("dir")).toBe("rtl");
});

it("reuses the repository scope picker dialog on the draft hero for multi-repo selection and group naming", async () => {
  using _environment = installFakeEnvironment([], {
    capabilities: { multiRepositoryWorkspaces: true },
    extraProjects: [
      { id: ProjectId.make("project-alpha"), title: "alpha" },
      {
        id: ProjectId.make("project-beta"),
        title: "beta",
        trackedFolders: [{ name: "docs", path: "/workspace/docs" }],
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-manual-order");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  // The shell snapshot has arrived once the sidebar lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  if (!trigger) throw new Error("The draft project picker did not render.");
  await userEvent.click(page.elementLocator(trigger));
  await expect.element(page.getByRole("option", { name: /beta/ })).toBeVisible();

  await expect
    .element(page.getByRole("option", { name: /render/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("button", { name: "Add project", exact: true }))
    .toBeVisible();

  await page.getByRole("option", { name: /beta/ }).click();
  await expect.element(page.getByRole("textbox", { name: "Search repositories" })).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Group name" })).toBeVisible();
  expect(
    useComposerDraftStore.getState().getDraftSession(draftId)?.selectedProjectIds,
  ).toBeUndefined();
  await page.getByRole("textbox", { name: "Group name" }).fill("Client and API");
  expect(page.getByRole("radio").elements()).toHaveLength(0);
  await expect
    .element(page.getByRole("textbox", { name: "Group name" }))
    .toHaveValue("Client and API");
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...composition,
    });
    page.getByRole("textbox", { name: "Group name" }).element().dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  }
  await expect.element(page.getByRole("textbox", { name: "Group name" })).toBeVisible();
  expect(
    useComposerDraftStore.getState().getDraftSession(draftId)?.selectedProjectIds,
  ).toBeUndefined();
  await page.getByRole("textbox", { name: "Group name" }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("textbox", { name: "Group name" })).not.toBeInTheDocument();
  expect(
    useComposerDraftStore.getState().getDraftSession(draftId)?.selectedProjectIds,
  ).toBeUndefined();
  await userEvent.click(page.elementLocator(trigger));
  await expect
    .element(page.getByRole("option", { name: /beta/ }))
    .toHaveAttribute("aria-selected", "false");
  await page.getByRole("option", { name: /beta/ }).click();
  await page.getByRole("textbox", { name: "Group name" }).fill("Client and API");
  await page.getByRole("button", { name: "Use 2 repositories", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).some(
        (draft) => draft.selectedProjectIds?.length === 2,
      ),
    ).toBe(true),
  );
  const session = Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).find(
    (draft) => (draft.selectedProjectIds?.length ?? 0) === 2,
  );
  expect(session).toMatchObject({
    selectedProjectIds: ["project-beta", PROJECT_ID],
    envMode: "worktree",
    groupTitle: "Client and API",
  });

  // Ad hoc combined workspaces derive tags only from flattened roots, omitting tags that belong
  // solely to an individual member's tracked folders.
  const tagBetaId = TagId.make("33333333-3333-4333-8333-333333333333");
  const tagDocsId = TagId.make("44444444-4444-4444-8444-444444444444");
  const now = IsoDateTime.make("2026-12-25T00:00:00.000Z");
  using _resetTags = {
    [Symbol.dispose]: () => {
      tagRegistryOverride.current = null;
    },
  };
  tagRegistryOverride.current = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagBetaId,
          name: "Beta",
          normalizedName: "beta",
          color: "blue",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagDocsId,
          name: "Docs",
          normalizedName: "docs",
          color: "amber",
          sortOrder: 1,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: `folder:${ENVIRONMENT_ID}:/workspace/beta`,
          tagId: tagBetaId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
        {
          repositoryKey: `folder:${ENVIRONMENT_ID}:/workspace/docs`,
          tagId: tagDocsId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
      ],
    },
  ]);
  await vi.waitFor(() => {
    expect(document.querySelector(`[data-draft-derived-tag="${tagBetaId}"]`)?.textContent).toBe(
      "#Beta",
    );
  });
  expect(document.querySelector(`[data-draft-derived-tag="${tagDocsId}"]`)).toBeNull();
});

it("selects multiple repositories in the new-thread command palette before starting a draft", async () => {
  const alphaId = ProjectId.make("project-alpha");
  const repositoryIdentity = {
    canonicalKey: "example.com/team/alpha",
    name: "alpha",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://example.com/team/alpha.git",
    },
  };
  using _environment = installFakeEnvironment([], {
    capabilities: { multiRepositoryWorkspaces: true },
    extraProjects: [
      { id: ProjectId.make("older-alpha"), title: "older-alpha", repositoryIdentity },
      { id: alphaId, title: "alpha", repositoryIdentity },
      { id: ProjectId.make("project-beta"), title: "beta" },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-palette-multi-project");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, alphaId), draftId);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("alpha", { exact: true }).first()).toBeVisible();
  openCommandPalette({ open: "new-thread-in" });
  const alpha = page.getByRole("option", { name: /alpha/ });
  const beta = page.getByRole("option", { name: /beta/ });
  await expect.element(page.getByRole("button", { name: "Start (0)", exact: true })).toBeDisabled();
  await expect.element(alpha.getByText("/workspace/alpha", { exact: true })).toBeVisible();
  await alpha.click();
  await expect.element(page.getByRole("combobox")).toBeVisible();
  await expect.element(alpha).toHaveAttribute("aria-checked", "true");
  await expect.element(page.getByRole("button", { name: "Start (1)", exact: true })).toBeEnabled();
  await alpha.click();
  await expect.element(alpha).toHaveAttribute("aria-checked", "false");
  await expect.element(page.getByRole("button", { name: "Start (0)", exact: true })).toBeDisabled();
  await alpha.click();
  await beta.click();
  await expect.element(page.getByRole("button", { name: "Start (2)", exact: true })).toBeEnabled();
  await userEvent.keyboard("{Escape}");
  openCommandPalette({ open: "new-thread-in" });
  await expect.element(alpha).toHaveAttribute("aria-checked", "false");
  await expect.element(beta).toHaveAttribute("aria-checked", "false");
  await alpha.click();
  await page.getByRole("combobox").fill("beta");
  await expect.element(alpha).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(beta).toHaveAttribute("aria-checked", "true");
  await expect.element(page.getByRole("button", { name: "Start (2)", exact: true })).toBeEnabled();
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await vi.waitFor(() => {
    expect(
      Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).some(
        (draft) =>
          draft.selectedProjectIds?.join(",") === "project-alpha,project-beta" &&
          draft.envMode === "worktree",
      ),
    ).toBe(true);
  });
  // The closing command palette can still restore focus after the draft has rendered.
  await expect.element(page.getByTestId("command-palette")).not.toBeInTheDocument();
  const trigger = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    if (!element?.textContent.includes("alpha + beta")) {
      throw new Error("The grouped draft project picker did not render.");
    }
    return element;
  });
  await userEvent.click(page.elementLocator(trigger));
  const alphaOption = page.getByRole("option", { name: /^alpha\b/ });
  await expect.element(alphaOption).toHaveAttribute("aria-selected", "true");
  await alphaOption.click();
  expect(page.getByRole("radio").elements()).toHaveLength(0);
  await expect.element(alphaOption).toHaveAttribute("aria-selected", "false");
  await expect
    .element(page.getByRole("option", { name: /^beta\b/ }))
    .toHaveAttribute("aria-selected", "true");
});

it("supports switching scratch tags, filtering repositories by tag, and opening derived tags in the draft hero", async () => {
  const scratchProjectId = ProjectId.make("project-scratch-tags");
  const beidouProjectId = ProjectId.make("project-beidou-fe");
  const bankProjectId = ProjectId.make("project-bank-api");
  const tagBeidouId = TagId.make("11111111-1111-4111-8111-111111111111");
  const tagT3Id = TagId.make("22222222-2222-4222-8222-222222222222");
  const now = IsoDateTime.make("2026-12-25T00:00:00.000Z");

  using _environment = installFakeEnvironment([], {
    capabilities: { multiRepositoryWorkspaces: true, repositoryTags: true },
    extraProjects: [
      { id: scratchProjectId, title: "scratch" },
      {
        id: beidouProjectId,
        title: "beidou-fe",
        repositoryIdentity: {
          canonicalKey: "repo:beidou-fe",
          name: "beidou-fe",
          provider: SourceControlProviderKind.make("github"),
          displayName: "beidou-fe",
          rootPath: "/workspace/beidou-fe",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://example.com/team/beidou-fe.git",
          },
        },
      },
      {
        id: bankProjectId,
        title: "bank-api",
        repositoryIdentity: {
          canonicalKey: "repo:bank-api",
          name: "bank-api",
          provider: SourceControlProviderKind.make("github"),
          displayName: "bank-api",
          rootPath: "/workspace/bank-api",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://example.com/team/bank-api.git",
          },
        },
      },
    ],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  using _scratchRpc = answerRpc(WS_METHODS.projectsEnsureScratch, () =>
    Effect.succeed({ projectId: scratchProjectId }),
  );
  using _tagsRpc = answerRpc(WS_METHODS.tagsSubscribe, () =>
    Stream.make({
      tags: [
        {
          id: tagBeidouId,
          name: "Beidou",
          normalizedName: "beidou",
          color: "blue",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagT3Id,
          name: "T3code",
          normalizedName: "t3code",
          color: "emerald",
          sortOrder: 1,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: "repo:beidou-fe",
          tagId: tagBeidouId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
        {
          repositoryKey: "repo:bank-api",
          tagId: tagT3Id,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
      ],
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-hero-tags");
  const unknownRemoteTagId = TagId.make("99999999-9999-4999-8999-999999999999");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, scratchProjectId), draftId);
  useComposerDraftStore
    .getState()
    .setDraftThreadContext(draftId, { initialScratchTagIds: [unknownRemoteTagId] });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  // 1. Scratch draft displays the tag switcher, preserves unknown remote IDs when toggling visible tags, and supports clearing.
  const tagTrigger = page.getByRole("button", { name: "Add tag", exact: true });
  await expect.element(tagTrigger).toBeVisible();
  await tagTrigger.click();

  await page.getByRole("button", { name: "#Beidou", exact: true }).click();
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.initialScratchTagIds).toEqual(
      [unknownRemoteTagId, tagBeidouId],
    );
  });
  await page.getByRole("button", { name: "#T3code", exact: true }).click();
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.initialScratchTagIds).toEqual(
      [unknownRemoteTagId, tagBeidouId, tagT3Id],
    );
  });
  const twoTagsButton = page.getByRole("button", { name: "#Beidou, #T3code", exact: true });
  await expect.element(twoTagsButton).toBeVisible();
  // Two selected tags stay fully visible inline without "+1".
  expect(twoTagsButton.element().textContent).toContain("#Beidou");
  expect(twoTagsButton.element().textContent).toContain("#T3code");
  expect(twoTagsButton.element().textContent).not.toContain("+1");

  await page.getByRole("button", { name: "Clear tags", exact: true }).click();
  await vi.waitFor(() => {
    expect(
      useComposerDraftStore.getState().getDraftSession(draftId)?.initialScratchTagIds,
    ).toBeUndefined();
  });

  // 2. Repo picker filters by tag, offers tagged no-repo start, and switches to a repo.
  const projectTrigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  if (!projectTrigger) throw new Error("The draft project picker did not render.");
  await userEvent.click(page.elementLocator(projectTrigger));

  const tagFilterGroup = page.getByTestId("repository-picker-tag-filters");
  await expect.element(tagFilterGroup).toBeVisible();
  await tagFilterGroup.getByRole("button", { name: "#Beidou", exact: true }).click();

  await expect.element(page.getByRole("option", { name: /beidou-fe/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /bank-api/ })).not.toBeInTheDocument();

  await page.getByRole("button", { name: "Start in #Beidou (No repo)", exact: true }).click();
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.initialScratchTagIds).toEqual(
      [tagBeidouId],
    );
  });

  // 3. Picking a repo with typed prompt preserves the prompt, clears manual scratch tags, and renders the derived tag trigger.
  useComposerDraftStore.getState().setPrompt(draftId, "Investigate power telemetry");
  await userEvent.click(page.elementLocator(projectTrigger));
  await page
    .getByTestId("repository-picker-tag-filters")
    .getByRole("button", { name: "#Beidou", exact: true })
    .click();
  await page.getByRole("option", { name: /beidou-fe/ }).click();
  await page.getByRole("button", { name: "Use beidou-fe", exact: true }).click();

  await vi.waitFor(() => {
    const derivedTrigger = document.querySelector<HTMLElement>(
      `[data-draft-derived-tag="${tagBeidouId}"]`,
    );
    expect(derivedTrigger?.textContent).toBe("#Beidou");
  });
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
    "Investigate power telemetry",
  );
  expect(
    useComposerDraftStore.getState().getDraftSession(draftId)?.initialScratchTagIds,
  ).toBeUndefined();

  // Clicking the derived tag opens the picker pre-filtered to #Beidou, and switching back to tagged scratch keeps the prompt.
  await userEvent.click(
    page.elementLocator(
      document.querySelector<HTMLElement>(`[data-draft-derived-tag="${tagBeidouId}"]`)!,
    ),
  );
  await expect
    .element(
      page
        .getByTestId("repository-picker-tag-filters")
        .getByRole("button", { name: "#Beidou", exact: true }),
    )
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(page.getByRole("option", { name: /beidou-fe/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /bank-api/ })).not.toBeInTheDocument();

  // Clear the pre-selected beidou-fe to switch back to tagged no-repo draft.
  await page.getByRole("button", { name: "Clear selection", exact: true }).click();
  await page.getByRole("button", { name: "Start in #Beidou (No repo)", exact: true }).click();
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.initialScratchTagIds).toEqual(
      [tagBeidouId],
    );
  });
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
    "Investigate power telemetry",
  );

  // 4. If the tag registry becomes empty while filtered (e.g., remote machine disconnects),
  // the filter strip keeps the "All" reset control visible so users can clear the filter.
  const openTrigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  if (!openTrigger) throw new Error("Expected draft project trigger");
  await userEvent.click(page.elementLocator(openTrigger));
  await page
    .getByTestId("repository-picker-tag-filters")
    .getByRole("button", { name: "#Beidou", exact: true })
    .click();
  await expect.element(page.getByRole("option", { name: /bank-api/ })).not.toBeInTheDocument();

  using _resetTagsAfterEmpty = {
    [Symbol.dispose]: () => {
      tagRegistryOverride.current = null;
    },
  };
  tagRegistryOverride.current = deriveMergedTagRegistry([]);
  await expect
    .element(
      page
        .getByTestId("repository-picker-tag-filters")
        .getByRole("button", { name: "All", exact: true }),
    )
    .toBeVisible();
  await page
    .getByTestId("repository-picker-tag-filters")
    .getByRole("button", { name: "All", exact: true })
    .click();
  await expect.element(page.getByRole("option", { name: /beidou-fe/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /bank-api/ })).toBeVisible();

  // 5. With 5 tags, the filter strip shows 4 collapsed tags plus "+1", expands on click,
  // promotes a chosen overflow tag into the single row on collapse, and hides inline scratch tags
  // only when more than 2 tags are selected.
  const tagFrontId = TagId.make("33333333-3333-4333-8333-333333333333");
  const tagBankId = TagId.make("44444444-4444-4444-8444-444444444444");
  const tagEmptyId = TagId.make("55555555-5555-4555-8555-555555555555");
  tagRegistryOverride.current = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagBeidouId,
          name: "Beidou",
          normalizedName: "beidou",
          color: "blue",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagT3Id,
          name: "T3code",
          normalizedName: "t3code",
          color: "emerald",
          sortOrder: 1,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagFrontId,
          name: "Frontend",
          normalizedName: "frontend",
          color: "violet",
          sortOrder: 2,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagBankId,
          name: "Bank",
          normalizedName: "bank",
          color: "amber",
          sortOrder: 3,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
        {
          id: tagEmptyId,
          name: "Empty",
          normalizedName: "empty",
          color: "rose",
          sortOrder: 4,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: "repo:beidou-fe",
          tagId: tagBeidouId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
        {
          repositoryKey: "repo:beidou-fe",
          tagId: tagFrontId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
        {
          repositoryKey: "repo:bank-api",
          tagId: tagFrontId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
        {
          repositoryKey: "repo:bank-api",
          tagId: tagT3Id,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
      ],
    },
  ]);

  const overflowToggle = page.getByTestId("repository-picker-tags-toggle");
  await expect.element(overflowToggle).toHaveTextContent("+1");
  await expect
    .element(
      page.getByTestId("repository-picker-tag-filters").getByRole("button", { name: "#Empty" }),
    )
    .not.toBeInTheDocument();

  await overflowToggle.click();
  await expect.element(overflowToggle).toHaveAttribute("aria-expanded", "true");
  await page
    .getByTestId("repository-picker-tag-filters")
    .getByRole("button", { name: "#Empty", exact: true })
    .click();
  await overflowToggle.click();
  // Collapsing promotes #Empty into the single row.
  await expect.element(overflowToggle).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(
      page
        .getByTestId("repository-picker-tag-filters")
        .getByRole("button", { name: "#Empty", exact: true }),
    )
    .toHaveAttribute("aria-pressed", "true");

  // 3 selected scratch tags collapse the 3rd tag into "+1".
  useComposerDraftStore.getState().setDraftThreadContext(draftId, {
    initialScratchTagIds: [tagBeidouId, tagT3Id, tagFrontId],
  });
  await vi.waitFor(() => {
    const triggerEl = document.querySelector<HTMLElement>("[data-draft-tag-trigger]");
    expect(triggerEl?.textContent).toContain("#Beidou");
    expect(triggerEl?.textContent).toContain("#T3code");
    expect(triggerEl?.textContent).toContain("+1");
  });

  // 6. Maximum-length 40-char unbroken tags stay within bounds in the draft heading,
  // single-row filter bar (including when opening derived "+1" with 0 overflow), and repository rows.
  await page
    .getByTestId("repository-picker-tag-filters")
    .getByRole("button", { name: "All" })
    .click();
  await page.getByRole("option", { name: /beidou-fe/ }).click();
  await page.getByRole("button", { name: "Use beidou-fe", exact: true }).click();
  const maxLenTagName = "W".repeat(40);
  tagRegistryOverride.current = deriveMergedTagRegistry([
    {
      tags: (
        [
          {
            id: tagBeidouId,
            name: maxLenTagName,
            normalizedName: maxLenTagName.toLowerCase(),
            color: "blue",
            sortOrder: 0,
          },
          {
            id: tagT3Id,
            name: "Observability",
            normalizedName: "observability",
            color: "emerald",
            sortOrder: 1,
          },
          {
            id: tagFrontId,
            name: "BackendServices",
            normalizedName: "backendservices",
            color: "violet",
            sortOrder: 2,
          },
        ] as const
      ).map((tag) => ({
        ...tag,
        pinnedAt: null,
        createdAt: now,
        updatedAt: now,
        updatedByEnvironmentId: ENVIRONMENT_ID,
        deletedAt: null,
        mergedIntoTagId: null,
      })),
      repositoryTags: [tagBeidouId, tagT3Id, tagFrontId].map((tagId) => ({
        repositoryKey: "repo:beidou-fe",
        tagId,
        updatedAt: now,
        updatedByEnvironmentId: ENVIRONMENT_ID,
        deletedAt: null,
      })),
    },
  ]);
  await vi.waitFor(() => {
    expect(document.querySelector("[data-draft-derived-tag-overflow]")?.textContent).toBe("+1");
  });
  const longDerivedTrigger = document.querySelector<HTMLElement>(
    `[data-draft-derived-tag="${tagBeidouId}"]`,
  );
  if (!longDerivedTrigger) throw new Error("Expected max-length derived tag trigger");
  const heroContainer = longDerivedTrigger.closest<HTMLElement>("div.mx-auto");
  if (!heroContainer) throw new Error("Expected draft hero container");
  const prevHeroWidth = heroContainer.style.width;
  try {
    heroContainer.style.width = "260px";
    expect(longDerivedTrigger.getBoundingClientRect().right).toBeLessThanOrEqual(
      heroContainer.getBoundingClientRect().right + 1,
    );
  } finally {
    heroContainer.style.width = prevHeroWidth;
  }
  await userEvent.click(
    page.elementLocator(document.querySelector<HTMLElement>("[data-draft-derived-tag-overflow]")!),
  );
  await expect
    .element(
      page
        .getByTestId("repository-picker-tag-filters")
        .getByRole("button", { name: "#BackendServices" }),
    )
    .toBeVisible();
  const beidouOptionEl = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (option) => option.textContent?.includes("beidou-fe"),
  );
  if (!beidouOptionEl) throw new Error("Expected beidou-fe option row");
  const optionRect = beidouOptionEl.getBoundingClientRect();
  const maxLenBadgeText = Array.from(beidouOptionEl.querySelectorAll<HTMLElement>("span")).find(
    (span) => span.textContent === `#${maxLenTagName}`,
  );
  if (!maxLenBadgeText) throw new Error("Expected max-length repository tag badge");
  expect(maxLenBadgeText.getBoundingClientRect().right).toBeLessThanOrEqual(optionRect.right + 1);

  // Unbound maximum-length tag wraps cleanly inside the empty-results message without clipping.
  await page.getByRole("button", { name: "Clear selection", exact: true }).click();
  tagRegistryOverride.current = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagEmptyId,
          name: maxLenTagName,
          normalizedName: maxLenTagName.toLowerCase(),
          color: "rose",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [],
    },
  ]);
  await page
    .getByTestId("repository-picker-tag-filters")
    .getByRole("button", { name: `#${maxLenTagName}` })
    .click();
  await vi.waitFor(() => {
    const emptyEl = page
      .getByText(`No repositories in #${maxLenTagName}.`, { exact: true })
      .element();
    const popupEl = emptyEl.closest<HTMLElement>('[role="dialog"]');
    if (!popupEl) throw new Error("Expected empty state inside dialog");
    expect(emptyEl.scrollWidth).toBeLessThanOrEqual(emptyEl.clientWidth + 1);
    expect(emptyEl.getBoundingClientRect().right).toBeLessThanOrEqual(
      popupEl.getBoundingClientRect().right + 1,
    );
  });
});

it("hides scratch tag editing and tagged scratch creation when the scratch environment lacks repositoryTags even with a populated tag registry", async () => {
  const scratchProjectId = ProjectId.make("project-scratch-no-tags");
  const beidouProjectId = ProjectId.make("project-beidou-no-tags");
  const tagBeidouId = TagId.make("11111111-1111-4111-8111-111111111111");
  const now = IsoDateTime.make("2026-12-25T00:00:00.000Z");

  // Simulate another connected tag-capable environment populating the merged registry while this scratch environment lacks repositoryTags.
  tagRegistryOverride.current = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagBeidouId,
          name: "Beidou",
          normalizedName: "beidou",
          color: "blue",
          sortOrder: 0,
          pinnedAt: null,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: "repo:beidou-fe",
          tagId: tagBeidouId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
      ],
    },
  ]);
  using _resetRegistry = {
    [Symbol.dispose]: () => {
      tagRegistryOverride.current = null;
    },
  };

  using _environment = installFakeEnvironment([], {
    capabilities: { multiRepositoryWorkspaces: true },
    extraProjects: [
      { id: scratchProjectId, title: "scratch" },
      {
        id: beidouProjectId,
        title: "beidou-fe",
        repositoryIdentity: {
          canonicalKey: "repo:beidou-fe",
          name: "beidou-fe",
          provider: SourceControlProviderKind.make("github"),
          displayName: "beidou-fe",
          rootPath: "/workspace/beidou-fe",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://example.com/team/beidou-fe.git",
          },
        },
      },
    ],
    scratchWorkspaceRoot: "/workspace/scratch",
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-no-tag-capability");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, scratchProjectId), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await expect
    .element(page.getByRole("heading", { name: "What should we work on?" }))
    .toBeVisible();
  expect(document.querySelector("[data-draft-tag-trigger]")).toBeNull();

  // Opening the repo picker still shows tag filter chips, but must NOT offer "Start in #Beidou (No repo)".
  const projectTrigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  if (!projectTrigger) throw new Error("The draft project picker did not render.");
  await userEvent.click(page.elementLocator(projectTrigger));

  const tagFilterGroup = page.getByTestId("repository-picker-tag-filters");
  await expect.element(tagFilterGroup).toBeVisible();
  await tagFilterGroup.getByRole("button", { name: "#Beidou", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /beidou-fe/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Start in #Beidou (No repo)", exact: true }))
    .not.toBeInTheDocument();
});

it("pre-selects saved multi-root repos, updates and clears ad-hoc group titles, and guards multiRepositoryWorkspaces", async () => {
  const betaProjectId = ProjectId.make("project-beta");
  const gammaProjectId = ProjectId.make("project-gamma");
  const savedGroupId = ProjectId.make("project-saved-group");

  using _environment = installFakeEnvironment([], {
    capabilities: { multiRepositoryWorkspaces: true, repositoryTags: true },
    extraProjects: [
      { id: betaProjectId, title: "beta" },
      { id: gammaProjectId, title: "gamma" },
      {
        id: savedGroupId,
        title: "Saved Duo",
        workspaceConfig: {
          version: 1,
          roots: [
            {
              id: WorkspaceRootId.make("root-render"),
              alias: "render",
              sourcePath: "/workspace/render",
              description: "",
              defaultSelected: true,
              accessIntent: "write",
            },
            {
              id: WorkspaceRootId.make("root-beta"),
              alias: "beta",
              sourcePath: "/workspace/beta",
              description: "",
              defaultSelected: true,
              accessIntent: "write",
            },
          ],
        },
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-saved-multiroot");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, savedGroupId), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  // 1. Saved multi-root project opens the draft picker with both member repos pre-selected.
  const projectTrigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  if (!projectTrigger) throw new Error("The draft project picker did not render.");
  await userEvent.click(page.elementLocator(projectTrigger));

  await expect
    .element(page.getByRole("option", { name: /render/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("option", { name: /beta/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("option", { name: /gamma/ }))
    .toHaveAttribute("aria-selected", "false");

  // 2. Adding a 3rd repo without typing a custom group name leaves groupTitle null (auto-derived).
  await page.getByRole("option", { name: /gamma/ }).click();
  const groupInput = page.getByRole("textbox", { name: "Group name" });
  await expect.element(groupInput).toHaveValue("");
  await page.getByRole("button", { name: "Use 3 repositories", exact: true }).click();

  await vi.waitFor(() => {
    const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    expect(trigger?.textContent).toContain("+1");
  });

  // 3. Typing a custom name applies it, and clearing it reverts back to the auto-derived title.
  await userEvent.click(
    page.elementLocator(document.querySelector<HTMLElement>("[data-draft-project-trigger]")!),
  );
  await page.getByRole("textbox", { name: "Group name" }).fill("Core Stack");
  await page.getByRole("button", { name: "Use 3 repositories", exact: true }).click();
  await vi.waitFor(() => {
    expect(
      document
        .querySelector<HTMLElement>("[data-draft-project-trigger]")
        ?.getAttribute("aria-label"),
    ).toBe("Core Stack");
  });

  await userEvent.click(
    page.elementLocator(document.querySelector<HTMLElement>("[data-draft-project-trigger]")!),
  );
  await page.getByRole("textbox", { name: "Group name" }).clear();
  await page.getByRole("button", { name: "Use 3 repositories", exact: true }).click();
  await vi.waitFor(() => {
    const label = document
      .querySelector<HTMLElement>("[data-draft-project-trigger]")
      ?.getAttribute("aria-label");
    expect(label).not.toBe("Core Stack");
    expect(label).toContain("+1");
    expect(document.querySelector("header")?.textContent).toContain("+1");
  });
});

it("prevents combining multiple repositories in the draft picker when multiRepositoryWorkspaces is absent", async () => {
  const betaProjectId = ProjectId.make("project-beta-legacy");
  using _environment = installFakeEnvironment([], {
    capabilities: { repositoryTags: true },
    extraProjects: [{ id: betaProjectId, title: "beta" }],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const draftId = DraftId.make("draft-legacy-no-multirepo");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  await userEvent.click(
    page.elementLocator(document.querySelector<HTMLElement>("[data-draft-project-trigger]")!),
  );
  await expect
    .element(page.getByRole("option", { name: /render/ }))
    .toHaveAttribute("aria-selected", "true");
  // Clicking beta replaces the single selection instead of stacking a 2nd repository.
  await page.getByRole("option", { name: /beta/ }).click();
  await expect
    .element(page.getByRole("option", { name: /beta/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("option", { name: /render/ }))
    .toHaveAttribute("aria-selected", "false");
  await expect.element(page.getByRole("button", { name: "Use beta", exact: true })).toBeVisible();
});

it("runs Sidebar tag + quick-start directly on 1-repo tags and forces the picker on Shift+Click", async () => {
  const tagOneId = TagId.make("77777777-7777-4777-8777-777777777777");
  const soloProjectId = ProjectId.make("project-solo-quickstart");
  const now = IsoDateTime.make("2026-12-26T00:00:00.000Z");
  tagRegistryOverride.current = deriveMergedTagRegistry([
    {
      tags: [
        {
          id: tagOneId,
          name: "SoloTag",
          normalizedName: "solotag",
          color: "blue",
          sortOrder: 0,
          pinnedAt: now,
          createdAt: now,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
          mergedIntoTagId: null,
        },
      ],
      repositoryTags: [
        {
          repositoryKey: "repo:solo-quickstart",
          tagId: tagOneId,
          updatedAt: now,
          updatedByEnvironmentId: ENVIRONMENT_ID,
          deletedAt: null,
        },
      ],
    },
  ]);
  using _resetRegistry = {
    [Symbol.dispose]: () => {
      tagRegistryOverride.current = null;
    },
  };

  using _environment = installFakeEnvironment([], {
    capabilities: { multiRepositoryWorkspaces: true, repositoryTags: true },
    extraProjects: [
      {
        id: soloProjectId,
        title: "solo-quickstart",
        repositoryIdentity: {
          canonicalKey: "repo:solo-quickstart",
          name: "solo-quickstart",
          provider: SourceControlProviderKind.make("github"),
          displayName: "solo-quickstart",
          rootPath: "/workspace/solo-quickstart",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://example.com/team/solo-quickstart.git",
          },
        },
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    capitalizeProjectNames: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    sidebarGroupBy: "tag",
  });
  await page.viewport(1400, 900);

  const draftId = DraftId.make("draft-sidebar-quickstart");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const plusButton = page.getByRole("button", { name: "New thread in SoloTag" });
  await expect.element(plusButton).toBeInTheDocument();

  // Plain click jumps directly to solo-quickstart draft without opening the picker dialog.
  plusButton.element().dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    expect(document.querySelector<HTMLElement>("[data-draft-project-trigger]")?.textContent).toBe(
      "solo-quickstart",
    );
  });
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  // Shift+Click forces the picker dialog open for #SoloTag.
  plusButton
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }));
  await expect.element(page.getByRole("heading", { name: "New thread in #SoloTag" })).toBeVisible();
});
