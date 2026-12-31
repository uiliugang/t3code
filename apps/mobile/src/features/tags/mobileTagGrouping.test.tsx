// oxlint-disable t3code/no-mock-soup-in-tests -- renders React Native tag sheets and settings screen in jsdom against mocked native UI primitives and atom commands.
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  EMPTY_REPOSITORY_USAGE,
  type RepositoryUsageLookup,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  deriveMergedTagRegistry,
  type MergedTagRegistry,
  orderTagWriteTargets,
} from "@t3tools/client-runtime/state/tags";
import { buildSidebarGroupedSections } from "@t3tools/client-runtime/state/sidebar-tag-projection";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  type RepositoryTagBinding,
  type TagEntity,
  TagId,
  ThreadId,
  TrimmedNonEmptyString,
  WorkspaceRootId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { threadJumpTarget } from "../keyboard/threadKeyboardShortcuts";
import { QueuedThreadMessageSchema } from "../../state/thread-outbox-model";
import { makeThreadShellFixture } from "../../test-fixtures";

const decodeQueuedThreadMessage = Schema.decodeUnknownSync(QueuedThreadMessageSchema);

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const tagAId = TagId.make("11111111-1111-4111-8111-111111111111");
const tagBId = TagId.make("22222222-2222-4222-8222-222222222222");
const tagPinnedEmptyId = TagId.make("33333333-3333-4333-8333-333333333333");
const tagHiddenEmptyId = TagId.make("44444444-4444-4444-8444-444444444444");
const nowIso = IsoDateTime.make("2026-12-24T01:00:00.000Z");

const harness = vi.hoisted(() => ({
  tagRegistry: null as MergedTagRegistry | null,
  projects: [] as EnvironmentProject[],
  repositoryUsage: undefined as RepositoryUsageLookup | undefined,
  capabilities: {
    repositoryTags: true,
    multiRepositoryWorkspaces: true,
  } as {
    repositoryTags?: boolean;
    multiRepositoryWorkspaces?: boolean;
  },
  openScratch: vi.fn(),
  createProject: vi.fn(),
  waitForProject: vi.fn(),
  setScratchThreadTags: vi.fn(),
  createTag: vi.fn(),
  updateTag: vi.fn(),
  deleteTag: vi.fn(),
  reorderTags: vi.fn(),
  setRepositoryTagsFanout: vi.fn(),
  dialogConfirm: vi.fn(),
  dialogAlert: vi.fn(),
  menuActions: [] as Array<{ id?: string; title: string }>,
  lastMenuPress: null as ((event: { nativeEvent: { event: string } }) => void) | null,
}));

function makeTag(input: {
  id: TagId;
  name: string;
  sortOrder: number;
  color?: TagEntity["color"];
  pinnedAt?: IsoDateTime | null;
  draftScopeDefault?: TagEntity["draftScopeDefault"];
}): TagEntity {
  return {
    id: input.id,
    name: input.name,
    normalizedName: input.name.trim().toLowerCase(),
    color: input.color ?? "blue",
    sortOrder: input.sortOrder,
    pinnedAt: input.pinnedAt ?? null,
    ...(input.draftScopeDefault === undefined
      ? {}
      : { draftScopeDefault: input.draftScopeDefault }),
    createdAt: nowIso,
    updatedAt: nowIso,
    updatedByEnvironmentId: envA,
    deletedAt: null,
    mergedIntoTagId: null,
  };
}

function makeBinding(repositoryKey: string, tagId: TagId): RepositoryTagBinding {
  return {
    repositoryKey,
    tagId,
    updatedAt: nowIso,
    updatedByEnvironmentId: envA,
    deletedAt: null,
  };
}

function makeProject(
  input: Partial<EnvironmentProject> &
    Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot">,
): EnvironmentProject {
  return {
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    ...input,
  };
}

function makeThread(
  input: Partial<EnvironmentThreadShell> &
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "projectId" | "title">,
): EnvironmentThreadShell {
  return makeThreadShellFixture({
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    archivedAt: null,
    latestUserMessageAt: nowIso,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...input,
  });
}

vi.mock("react-native", () => ({
  Platform: {
    OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios",
  },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TextInput: (props: {
    value?: string;
    onChangeText?: (text: string) => void;
    accessibilityLabel?: string;
    placeholder?: string;
  }) => (
    <input
      aria-label={props.accessibilityLabel ?? props.placeholder}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
    />
  ),
  Pressable: (props: {
    accessible?: boolean;
    accessibilityElementsHidden?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: {
      checked?: boolean;
      selected?: boolean;
      disabled?: boolean;
      expanded?: boolean;
    };
    className?: string;
    disabled?: boolean;
    onPress?: () => void;
    children?: ReactNode;
  }) => (
    <button
      aria-hidden={props.accessibilityElementsHidden}
      data-accessible={props.accessible === undefined ? undefined : String(props.accessible)}
      aria-label={props.accessibilityLabel}
      role={props.accessibilityRole}
      aria-checked={props.accessibilityState?.checked}
      aria-selected={props.accessibilityState?.selected}
      aria-expanded={props.accessibilityState?.expanded}
      className={props.className}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => <span data-symbol={props.name} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: (props: {
    value?: string;
    onChangeText?: (text: string) => void;
    accessibilityLabel?: string;
    placeholder?: string;
  }) => (
    <input
      aria-label={props.accessibilityLabel ?? props.placeholder}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: (props: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={props.disabled || props.loading} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/SearchField", () => ({
  SearchField: (props: {
    accessibilityLabel?: string;
    value?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value ?? ""}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div data-sheet-title={title}>
      <h2>{title}</h2>
      {children}
    </div>
  ),
}));
vi.mock("../../components/ui/SheetScrollView", () => ({
  SheetScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (...args: unknown[]) => harness.dialogAlert(...args),
  confirm: (...args: unknown[]) => harness.dialogConfirm(...args),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: {
    actions: Array<{ id?: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => {
    harness.menuActions = props.actions;
    harness.lastMenuPress = props.onPressAction;
    return <div>{props.children}</div>;
  },
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: (props: {
    title: string;
    actions?: ReadonlyArray<{ accessibilityLabel?: string; onPress?: () => void }>;
    children?: ReactNode;
  }) => (
    <div>
      <h1>{props.title}</h1>
      {props.actions?.map((action) => (
        <button
          key={action.accessibilityLabel ?? "action"}
          aria-label={action.accessibilityLabel}
          onClick={action.onPress}
        >
          {action.accessibilityLabel}
        </button>
      ))}
      {props.children}
    </div>
  ),
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <section>
      {title ? <h3>{title}</h3> : null}
      {children}
    </section>
  ),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => harness.projects,
  useRepositoryUsage: () => harness.repositoryUsage ?? EMPTY_REPOSITORY_USAGE,
  waitForProject: (...args: unknown[]) => harness.waitForProject(...args),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedEnvironmentLabels: () =>
    new Map([
      [envA, "GM5pro"],
      [envB, "GM3Pro"],
    ]),
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => ({ environment: { capabilities: harness.capabilities } }),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => "serverConfig",
  },
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    openScratch: "openScratch",
    create: "createProject",
  },
}));
vi.mock("../../state/tags", () => ({
  useMergedTagRegistry: () => harness.tagRegistry!,
  tagEnvironment: {
    setScratchThreadTags: "setScratchThreadTags",
    createTag: "createTag",
    updateTag: "updateTag",
    deleteTag: "deleteTag",
    reorderTags: "reorderTags",
    setRepositoryTagsFanout: "setRepositoryTagsFanout",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: string) => {
    switch (cmd) {
      case "openScratch":
        return harness.openScratch;
      case "createProject":
        return harness.createProject;
      case "setScratchThreadTags":
        return harness.setScratchThreadTags;
      case "createTag":
        return harness.createTag;
      case "updateTag":
        return harness.updateTag;
      case "deleteTag":
        return harness.deleteTag;
      case "reorderTags":
        return harness.reorderTags;
      case "setRepositoryTagsFanout":
        return harness.setRepositoryTagsFanout;
      default:
        return vi.fn();
    }
  },
}));
vi.mock("../../lib/uuid", () => {
  let count = 0;
  return { uuidv4: () => `uuid-${++count}` };
});

import { buildThreadListItems, buildThreadListRowItems } from "../threads/threadList";
import { TagGroupHeader } from "./TagGroupHeader";
import { DraftScratchTagSheet, ScratchThreadTagSheet } from "./ScratchThreadTagSheet";
import { RepositoryScopePickerSheet } from "./RepositoryScopePickerSheet";
import { useTagQuickStart } from "./useTagQuickStart";
import { SettingsTagsAndRepositoriesRouteScreen } from "../settings/SettingsTagsAndRepositoriesRouteScreen";

const repoA = makeProject({
  environmentId: envA,
  id: ProjectId.make("repo-a"),
  title: "dipper-fe",
  workspaceRoot: "/work/dipper-fe",
  repositoryIdentity: {
    canonicalKey: "github.com/org/dipper-fe",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:org/dipper-fe.git",
    },
  },
});

const repoB = makeProject({
  environmentId: envA,
  id: ProjectId.make("repo-b"),
  title: "beidou-api",
  workspaceRoot: "/work/beidou-api",
  repositoryIdentity: {
    canonicalKey: "github.com/org/beidou-api",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:org/beidou-api.git",
    },
  },
});

const repoOnlyEnvB = makeProject({
  environmentId: envB,
  id: ProjectId.make("repo-env-b"),
  title: "bank-proxy",
  workspaceRoot: "/remote/bank-proxy",
  repositoryIdentity: {
    canonicalKey: "github.com/org/bank-proxy",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:org/bank-proxy.git",
    },
  },
});

const repoAClone2 = makeProject({
  environmentId: envA,
  id: ProjectId.make("repo-a-clone"),
  title: "dipper-fe",
  workspaceRoot: "/alt/dipper-fe",
  repositoryIdentity: repoA.repositoryIdentity,
});

const manualMultiRootCombo = makeProject({
  environmentId: envA,
  id: ProjectId.make("dcim-combo"),
  title: "DCIM前后端",
  workspaceRoot: "/state/workspaces/projects/dcim-combo",
  workspaceConfig: {
    version: 1,
    roots: [
      {
        id: WorkspaceRootId.make("r1"),
        alias: "dipper-fe",
        sourcePath: repoA.workspaceRoot,
        description: "",
        accessIntent: "write",
        defaultSelected: true,
      },
      {
        id: WorkspaceRootId.make("r2"),
        alias: "beidou-api",
        sourcePath: repoB.workspaceRoot,
        description: "",
        accessIntent: "write",
        defaultSelected: true,
      },
    ],
  },
});

const scratchProject = makeProject({
  environmentId: envA,
  id: ProjectId.make("scratch"),
  title: "No project",
  workspaceRoot: "/state/scratch",
  isScratch: true,
});

function buildDefaultRegistry(): MergedTagRegistry {
  return deriveMergedTagRegistry([
    {
      tags: [
        makeTag({ id: tagAId, name: "TagA", sortOrder: 0, color: "blue" }),
        makeTag({ id: tagBId, name: "TagB", sortOrder: 1, color: "emerald" }),
        makeTag({
          id: tagPinnedEmptyId,
          name: "PinnedEmpty",
          sortOrder: 2,
          color: "amber",
          pinnedAt: nowIso,
        }),
        makeTag({ id: tagHiddenEmptyId, name: "HiddenEmpty", sortOrder: 3, color: "gray" }),
      ],
      repositoryTags: [
        makeBinding("github.com/org/dipper-fe", tagAId),
        makeBinding("github.com/org/dipper-fe", tagBId),
        makeBinding("github.com/org/beidou-api", tagBId),
        makeBinding("github.com/org/bank-proxy", tagAId),
      ],
    },
  ]);
}

function render(node: ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return {
    container,
    [Symbol.dispose]: () => {
      act(() => root.unmount());
    },
  };
}

beforeEach(() => {
  harness.tagRegistry = buildDefaultRegistry();
  harness.projects = [repoA, repoB, repoOnlyEnvB, manualMultiRootCombo, scratchProject];
  harness.capabilities = { repositoryTags: true, multiRepositoryWorkspaces: true };
  harness.openScratch.mockReset().mockResolvedValue({ _tag: "Success", value: scratchProject });
  harness.createProject
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: manualMultiRootCombo });
  harness.waitForProject.mockReset().mockResolvedValue(manualMultiRootCombo);
  harness.setScratchThreadTags.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  harness.createTag.mockReset().mockResolvedValue({
    _tag: "Success",
    value: makeTag({ id: tagAId, name: "New", sortOrder: 4 }),
  });
  harness.updateTag.mockReset().mockResolvedValue({
    _tag: "Success",
    value: makeTag({ id: tagAId, name: "Updated", sortOrder: 0 }),
  });
  harness.deleteTag.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  harness.reorderTags.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  harness.setRepositoryTagsFanout
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: undefined });
  harness.dialogConfirm.mockReset();
  harness.dialogAlert.mockReset();
  harness.menuActions = [];
  harness.lastMenuPress = null;
});

describe("mobile tag write routing", () => {
  it("picks the first connected environment and fans out to remaining environments when no local server exists", () => {
    expect(orderTagWriteTargets([envA, envB, envA], null)).toEqual([envA, envB]);
  });
});

describe("mobile grouped thread list projection", () => {
  it("renders unique occurrence keys in multi-home mode, dedupes unread/attention counts, hides empty tags, and keeps pinned empty tags", () => {
    const dualTaggedThread = makeThread({
      environmentId: envA,
      id: ThreadId.make("thread-dual"),
      projectId: repoA.id,
      title: "Dual tagged attention",
      hasPendingApprovals: true,
    });
    const pinnedThread = makeThread({
      environmentId: envA,
      id: ThreadId.make("thread-pinned"),
      projectId: repoB.id,
      title: "Pinned item",
      pinnedAt: nowIso,
    });

    const layout = buildThreadListItems({
      threads: [dualTaggedThread, pinnedThread],
      environmentId: null,
      searchQuery: "",
      now: nowIso,
      buildGroupedProjection: (activeThreads) =>
        buildSidebarGroupedSections({
          threads: activeThreads,
          projects: [repoA, repoB, scratchProject],
          tagRegistry: harness.tagRegistry!,
          groupBy: "tag",
          membershipMode: "multi",
        }),
    });

    expect(layout.dedupedAttentionCount).toBe(1);
    const groupLabels = layout.tagGroupSections?.map((entry) => entry.section.label);
    expect(groupLabels).toContain("PinnedEmpty");
    expect(groupLabels).toContain("TagA");
    expect(groupLabels).toContain("TagB");
    expect(groupLabels).not.toContain("HiddenEmpty");

    const rows = buildThreadListRowItems({
      items: layout.items,
      pendingTasks: [],
      tagGroupSections: layout.tagGroupSections,
    });
    const dualRows = rows.filter(
      (row) => row.type === "list-thread" && row.item.thread.id === dualTaggedThread.id,
    );
    expect(dualRows).toHaveLength(2);
    expect(new Set(dualRows.map((row) => row.key)).size).toBe(2);
    expect(dualRows.map((row) => row.key).sort()).toEqual([
      `tag:${tagAId}:${envA}:thread-dual`,
      `tag:${tagBId}:${envA}:thread-dual`,
    ]);
  });
});

describe("TagGroupHeader", () => {
  it("renders count, triggers + with tagId, and exposes pin/edit/delete menu actions", () => {
    const tag = harness.tagRegistry!.activeTagsById.get(tagAId)!;
    const onToggle = vi.fn();
    const onNewThreadForTag = vi.fn();
    const onChooseRepositoriesForTag = vi.fn();
    const onTogglePinTag = vi.fn();
    const onEditTag = vi.fn();
    const onDeleteTag = vi.fn();

    using screen = render(
      <TagGroupHeader
        groupKey={`tag:${tagAId}`}
        kind="tag"
        tag={tag}
        tagId={tagAId}
        repositoryKey={null}
        label={tag.name}
        pinned={false}
        collapsed={false}
        totalCount={3}
        dot="attention"
        onToggle={onToggle}
        onNewThreadForTag={onNewThreadForTag}
        onChooseRepositoriesForTag={onChooseRepositoriesForTag}
        onTogglePinTag={onTogglePinTag}
        onEditTag={onEditTag}
        onDeleteTag={onDeleteTag}
      />,
    );

    expect(screen.container.textContent).toContain("TagA");
    expect(screen.container.textContent).toContain("3");
    const addButton = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="New thread in TagA"]',
    )!;
    act(() => addButton.click());
    expect(onNewThreadForTag).toHaveBeenCalledWith(tagAId);

    expect(harness.menuActions.map((action) => action.id)).toEqual([
      "choose-repositories",
      "pin-toggle",
      "edit",
      "delete",
    ]);
    act(() => harness.lastMenuPress?.({ nativeEvent: { event: "choose-repositories" } }));
    act(() => harness.lastMenuPress?.({ nativeEvent: { event: "pin-toggle" } }));
    act(() => harness.lastMenuPress?.({ nativeEvent: { event: "edit" } }));
    act(() => harness.lastMenuPress?.({ nativeEvent: { event: "delete" } }));
    expect(onChooseRepositoriesForTag).toHaveBeenCalledWith(tagAId);
    expect(onTogglePinTag).toHaveBeenCalledWith(tag);
    expect(onEditTag).toHaveBeenCalledWith(tag);
    expect(onDeleteTag).toHaveBeenCalledWith(tag);

    const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
    const buttons = Array.from(screen.container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(3);
    expect(addButton.className).toContain("android:h-[48px]");
    expect(addButton.className).toContain("android:w-[48px]");
    const trailingChevron = buttons[2]!;
    expect(trailingChevron.querySelector('[data-symbol="chevron.down"]')).not.toBeNull();
    expect(trailingChevron.className).toContain("android:h-[48px]");
    expect(trailingChevron.className).toContain("android:w-[48px]");
    if (isAndroid) {
      expect(buttons.every((button) => Boolean(button.getAttribute("aria-label")))).toBe(true);
      expect(trailingChevron.getAttribute("aria-label")).toBe("Collapse TagA");
      expect(trailingChevron.getAttribute("aria-expanded")).toBe("true");
    } else {
      expect(trailingChevron.getAttribute("aria-hidden")).toBe("true");
      expect(trailingChevron.getAttribute("data-accessible")).toBe("false");
      expect(trailingChevron.getAttribute("aria-label")).toBeNull();
    }
    act(() => trailingChevron.click());
    expect(onToggle).toHaveBeenCalledWith(`tag:${tagAId}`);
  });

  it("folds the chevron into the single toggle button when no quick-add button is shown, and labels Expand when collapsed on Android", () => {
    const isAndroid = process.env.T3_MOBILE_TEST_PLATFORM === "android";
    const onToggleRepo = vi.fn();
    using repoScreen = render(
      <TagGroupHeader
        groupKey="repo:server"
        kind="repository"
        tag={null}
        tagId={null}
        repositoryKey="server"
        label="server"
        pinned={false}
        collapsed={false}
        totalCount={1}
        dot={null}
        onToggle={onToggleRepo}
      />,
    );

    const repoButtons = Array.from(
      repoScreen.container.querySelectorAll<HTMLButtonElement>("button"),
    );
    expect(repoButtons).toHaveLength(1);
    expect(repoButtons[0]?.getAttribute("aria-label")).toBe("server");
    expect(repoButtons[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(repoButtons[0]?.querySelector('[data-symbol="chevron.down"]')).not.toBeNull();
    act(() => repoButtons[0]?.click());
    expect(onToggleRepo).toHaveBeenCalledWith("repo:server");

    const tag = harness.tagRegistry!.activeTagsById.get(tagAId)!;
    const onToggleCollapsed = vi.fn();
    using collapsedTagScreen = render(
      <TagGroupHeader
        groupKey={`tag:${tagAId}`}
        kind="tag"
        tag={tag}
        tagId={tagAId}
        repositoryKey={null}
        label={tag.name}
        pinned={false}
        collapsed
        totalCount={2}
        dot={null}
        onToggle={onToggleCollapsed}
        onNewThreadForTag={vi.fn()}
      />,
    );
    const collapsedButtons = Array.from(
      collapsedTagScreen.container.querySelectorAll<HTMLButtonElement>("button"),
    );
    expect(collapsedButtons).toHaveLength(3);
    const trailingChevron = collapsedButtons[2]!;
    expect(trailingChevron.className).toContain("android:h-[48px]");
    expect(trailingChevron.className).toContain("android:w-[48px]");
    if (isAndroid) {
      expect(trailingChevron.getAttribute("aria-label")).toBe("Expand TagA");
      expect(trailingChevron.getAttribute("aria-expanded")).toBe("false");
    } else {
      expect(trailingChevron.getAttribute("aria-hidden")).toBe("true");
      expect(trailingChevron.getAttribute("data-accessible")).toBe("false");
      expect(trailingChevron.getAttribute("aria-label")).toBeNull();
    }
    act(() => trailingChevron.click());
    expect(onToggleCollapsed).toHaveBeenCalledWith(`tag:${tagAId}`);
  });
});

describe("RepositoryScopePickerSheet", () => {
  it("writes the resolved server and repository only for the chosen common tag", async () => {
    using screen = render(
      <RepositoryScopePickerSheet
        projects={[repoA]}
        tagRegistry={harness.tagRegistry!}
        environments={[
          { environmentId: envB, label: "GM3Pro", connected: true },
          { environmentId: envA, label: "GM5pro", connected: true },
        ]}
        initialTagFilter={null}
        onClose={vi.fn()}
        onResolved={vi.fn()}
      />,
    );

    act(() =>
      screen.container.querySelector<HTMLButtonElement>('button[aria-label="dipper-fe"]')!.click(),
    );
    const remember = Array.from(screen.container.querySelectorAll("button")).find(
      (button) => button.textContent === "Remember last selection",
    )!;
    expect(remember.disabled).toBe(true);
    act(() => harness.lastMenuPress!({ nativeEvent: { event: tagBId } }));
    act(() => remember.click());
    expect(harness.updateTag).not.toHaveBeenCalled();
    await act(async () => {
      Array.from(screen.container.querySelectorAll("button"))
        .find((button) => button.textContent === "Continue with 1 repository")!
        .click();
    });
    expect(harness.updateTag).toHaveBeenCalledExactlyOnceWith({
      id: tagBId,
      draftScopeDefault: {
        mode: "auto",
        rememberLastSelection: true,
        lastSelection: { environmentId: envA, repositoryKeys: ["github.com/org/dipper-fe"] },
      },
    });
  });

  it("hides multi-root projects, disables incompatible cross-env repos, disambiguates clones, and never locks #tagA on repo selection", async () => {
    const onResolved = vi.fn();
    const onClose = vi.fn();
    harness.projects = [
      repoA,
      repoAClone2,
      repoB,
      repoOnlyEnvB,
      manualMultiRootCombo,
      scratchProject,
    ];

    using screen = render(
      <RepositoryScopePickerSheet
        projects={harness.projects}
        tagRegistry={harness.tagRegistry!}
        environments={[
          { environmentId: envA, label: "GM5pro", connected: true },
          { environmentId: envB, label: "GM3Pro", connected: true },
        ]}
        initialTagFilter={tagAId}
        onClose={onClose}
        onResolved={onResolved}
      />,
    );

    expect(screen.container.textContent).not.toContain("DCIM前后端");
    // Same-machine duplicate clones are disambiguated by parent directory path.
    expect(screen.container.textContent).toContain("work");
    expect(screen.container.textContent).toContain("alt");

    // Expand to show all repositories so TagB-only repoB becomes visible.
    const showAllBtn = Array.from(screen.container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Show all repositories"),
    )!;
    act(() => showAllBtn.click());

    const repoBCheckbox = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="beidou-api"]',
    )!;
    const bankProxyCheckbox = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="bank-proxy"]',
    )!;
    expect(bankProxyCheckbox.disabled).toBe(false);

    act(() => repoBCheckbox.click());
    // Env-B-only repo is now disabled with intersection reason.
    expect(bankProxyCheckbox.disabled).toBe(true);
    expect(screen.container.textContent).toContain("GM3Pro");

    const confirmBtn = Array.from(screen.container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Continue with 1 repository"),
    )!;
    await act(async () => {
      confirmBtn.click();
    });

    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "single-repo",
        environmentId: envA,
        project: repoB,
        initialScratchTagIds: null,
      }),
    );
  });

  it("pre-fills initialScratchTagIds when 0 repos are selected from #tagA +", async () => {
    const onResolved = vi.fn();
    using screen = render(
      <RepositoryScopePickerSheet
        projects={harness.projects}
        tagRegistry={harness.tagRegistry!}
        environments={[{ environmentId: envA, label: "GM5pro", connected: true }]}
        initialTagFilter={tagAId}
        onClose={vi.fn()}
        onResolved={onResolved}
      />,
    );

    const startBtn = Array.from(screen.container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Start in #TagA"),
    )!;
    await act(async () => {
      startBtn.click();
    });

    expect(harness.openScratch).toHaveBeenCalledWith({ environmentId: envA, input: {} });
    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "scratch",
        environmentId: envA,
        project: scratchProject,
        initialScratchTagIds: [tagAId],
      }),
    );
  });

  it("resolves shared repository targets by ordered environment preference rather than alphabetical label", async () => {
    const zuluEnv = EnvironmentId.make("env-zulu");
    const alphaEnv = EnvironmentId.make("env-alpha");
    const sharedOnZulu: EnvironmentProject = {
      ...repoB,
      id: ProjectId.make("proj-shared-zulu"),
      environmentId: zuluEnv,
    };
    const sharedOnAlpha: EnvironmentProject = {
      ...repoB,
      id: ProjectId.make("proj-shared-alpha"),
      environmentId: alphaEnv,
    };
    const onResolved = vi.fn();

    using screen = render(
      <RepositoryScopePickerSheet
        projects={[sharedOnAlpha, sharedOnZulu]}
        tagRegistry={harness.tagRegistry!}
        environments={[
          { environmentId: zuluEnv, label: "Zulu", connected: true, machineKind: "laptop" },
          { environmentId: alphaEnv, label: "Alpha", connected: true, machineKind: "server" },
        ]}
        initialTagFilter={null}
        onClose={vi.fn()}
        onResolved={onResolved}
      />,
    );

    const repoCheckbox = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="beidou-api"]',
    )!;
    act(() => repoCheckbox.click());

    const confirmBtn = Array.from(screen.container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Continue with 1 repository"),
    )!;
    await act(async () => {
      confirmBtn.click();
    });

    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "single-repo",
        environmentId: zuluEnv,
        project: sharedOnZulu,
      }),
    );
  });
});

describe("ScratchThreadTagSheet", () => {
  it("lists all active tags including empty ones, supports clearing, and saves with source manual", async () => {
    const scratchThread = makeThread({
      environmentId: envA,
      id: ThreadId.make("scratch-1"),
      projectId: scratchProject.id,
      title: "Research",
      scratchTags: { tagIds: [tagAId], source: "auto", updatedAt: nowIso },
    });
    const onClose = vi.fn();

    using screen = render(<ScratchThreadTagSheet thread={scratchThread} onClose={onClose} />);
    expect(screen.container.textContent).toContain("HiddenEmpty");

    const tagBCheckbox = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="TagB"]',
    )!;
    act(() => tagBCheckbox.click());

    const saveBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Save",
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(harness.setScratchThreadTags).toHaveBeenCalledWith({
      environmentId: envA,
      threadId: scratchThread.id,
      tagIds: [tagAId, tagBId],
      source: "manual",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("disables Save while the tag registry is temporarily empty so existing draft tags are not erased", () => {
    const previousRegistry = harness.tagRegistry;
    harness.tagRegistry = deriveMergedTagRegistry([]);
    const onSave = vi.fn();
    const onClose = vi.fn();
    try {
      using screen = render(
        <DraftScratchTagSheet initialTagIds={[tagAId]} onSave={onSave} onClose={onClose} />,
      );
      const saveBtn = Array.from(screen.container.querySelectorAll("button")).find(
        (btn) => btn.textContent === "Save",
      )!;
      expect(saveBtn.disabled).toBe(true);
      act(() => saveBtn.click());
      expect(onSave).not.toHaveBeenCalled();
    } finally {
      harness.tagRegistry = previousRegistry;
    }
  });

  it("preserves unknown tag IDs from unloaded environments when saving in DraftScratchTagSheet", () => {
    const unknownRemoteTagId = TagId.make("99999999-9999-4999-8999-999999999999");
    const onSave = vi.fn();
    const onClose = vi.fn();

    using screen = render(
      <DraftScratchTagSheet
        initialTagIds={[unknownRemoteTagId]}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    const tagBCheckbox = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="TagB"]',
    )!;
    act(() => tagBCheckbox.click());

    const saveBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Save",
    )!;
    act(() => saveBtn.click());
    expect(onSave).toHaveBeenCalledWith([unknownRemoteTagId, tagBId]);
  });
});

describe("SettingsTagsAndRepositoriesRouteScreen", () => {
  it("clears only the saved selection while keeping hidden fixed preferences from another server", async () => {
    const fixed = {
      mode: "repositories",
      preferredEnvironmentId: envB,
      repositoryKeys: [TrimmedNonEmptyString.make("github.com/org/bank-proxy")],
    } as const;
    harness.tagRegistry = deriveMergedTagRegistry([
      {
        tags: [
          makeTag({
            id: tagAId,
            name: "TagA",
            sortOrder: 0,
            draftScopeDefault: {
              ...fixed,
              rememberLastSelection: true,
              lastSelection: {
                environmentId: envA,
                repositoryKeys: [TrimmedNonEmptyString.make("github.com/org/dipper-fe")],
              },
            },
          }),
        ],
        repositoryTags: [makeBinding("github.com/org/dipper-fe", tagAId)],
      },
    ]);
    using screen = render(<SettingsTagsAndRepositoriesRouteScreen />);
    act(() =>
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="Edit tag TagA"]')!
        .click(),
    );
    const button = (label: string) =>
      Array.from(screen.container.querySelectorAll("button")).find(
        (item) => item.textContent === label,
      )!;
    act(() => button("Clear last selection").click());
    await act(async () => button("Save").click());
    expect(harness.updateTag).toHaveBeenCalledWith(
      expect.objectContaining({
        id: tagAId,
        draftScopeDefault: { ...fixed, rememberLastSelection: true },
      }),
    );
  });

  it("supports tag CRUD, pin toggle, reorder, delete confirmation, and repository tag binding", async () => {
    using screen = render(<SettingsTagsAndRepositoriesRouteScreen />);

    expect(screen.container.textContent).toContain("TagA");
    expect(screen.container.textContent).toContain("dipper-fe");
    expect(screen.container.textContent).not.toContain("DCIM前后端");

    // Reorder TagA down.
    const moveDownButtons = screen.container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Move down"]',
    );
    await act(async () => {
      moveDownButtons[0]!.click();
    });
    expect(harness.reorderTags).toHaveBeenCalledWith({
      orderedTagIds: [tagBId, tagAId, tagPinnedEmptyId, tagHiddenEmptyId],
    });

    // Delete TagA shows confirmation mentioning bound repository count.
    const deleteButtons = screen.container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Delete tag"]',
    );
    act(() => deleteButtons[0]!.click());
    expect(harness.dialogConfirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("2"),
      }),
    );

    // Open binding sheet for repoA and save updated tags.
    const bindBtn = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Bind tags for dipper-fe"]',
    )!;
    act(() => bindBtn.click());
    const clearBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Clear",
    )!;
    act(() => clearBtn.click());
    const saveBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Save",
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(harness.setRepositoryTagsFanout).toHaveBeenCalledWith({
      repositoryKey: "github.com/org/dipper-fe",
      tagIds: [],
    });

    // Edit TagA to configure specific default repository.
    const editTagBtn = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit tag TagA"]',
    )!;
    act(() => editTagBtn.click());
    const specificModeBtn = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Specific repositories"]',
    )!;
    act(() => specificModeBtn.click());
    const repoCheckbox = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="dipper-fe"]',
    )!;
    act(() => repoCheckbox.click());
    const saveTagBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Save",
    )!;
    await act(async () => {
      saveTagBtn.click();
    });
    expect(harness.updateTag).toHaveBeenCalledWith(
      expect.objectContaining({
        id: tagAId,
        draftScopeDefault: {
          mode: "repositories",
          repositoryKeys: ["github.com/org/dipper-fe"],
        },
      }),
    );
  });
});

describe("Neon review regression guards (mobile)", () => {
  it("deduplicates multi-homed threads in threadJumpTarget so Cmd+2 jumps to the second distinct thread", () => {
    const t1 = makeThread({
      environmentId: envA,
      id: ThreadId.make("t-1"),
      projectId: repoA.id,
      title: "First",
    });
    const t2 = makeThread({
      environmentId: envA,
      id: ThreadId.make("t-2"),
      projectId: repoB.id,
      title: "Second",
    });
    const rows = [
      {
        type: "list-thread" as const,
        key: `tag:${tagAId}:${envA}:t-1`,
        item: { kind: "thread" as const, thread: t1, children: [], hasActiveChild: false },
      },
      {
        type: "list-thread" as const,
        key: `tag:${tagBId}:${envA}:t-1`,
        item: { kind: "thread" as const, thread: t1, children: [], hasActiveChild: false },
      },
      {
        type: "list-thread" as const,
        key: `tag:${tagBId}:${envA}:t-2`,
        item: { kind: "thread" as const, thread: t2, children: [], hasActiveChild: false },
      },
    ];

    const second = threadJumpTarget(rows as never, "thread.jump.2");
    expect(second?.type).toBe("list-thread");
    if (second?.type === "list-thread") {
      expect(second.item.thread.id).toBe(t2.id);
    }
  });

  it("persists creation.initialScratchTagIds through QueuedThreadMessageSchema", () => {
    const payload = {
      schemaVersion: 4,
      messageId: "msg-1",
      threadId: "t-scratch",
      environmentId: envA,
      commandId: "cmd-1",
      createdAt: nowIso,
      text: "hello",
      attachments: [],
      interactionMode: "default",
      runtimeMode: "full-access",
      creation: {
        projectId: scratchProject.id,
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        initialScratchTagIds: [tagAId],
      },
    };
    const decoded = decodeQueuedThreadMessage(payload);
    expect(decoded.creation?.initialScratchTagIds).toEqual([tagAId]);
  });

  it("does not short-circuit multi-root creation by path when existing project has different defaultSelected", async () => {
    const partialDefaultMultiRoot: EnvironmentProject = {
      ...manualMultiRootCombo,
      id: ProjectId.make("proj-partial-default"),
      workspaceConfig: {
        version: 1,
        roots: [
          {
            id: WorkspaceRootId.make("r1"),
            alias: "dipper-fe",
            sourcePath: repoA.workspaceRoot,
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
          {
            id: WorkspaceRootId.make("r2"),
            alias: "beidou-api",
            sourcePath: repoB.workspaceRoot,
            description: "",
            defaultSelected: false,
            accessIntent: "write",
          },
        ],
      },
    };
    const serverCreatedProject: EnvironmentProject = {
      ...partialDefaultMultiRoot,
      id: ProjectId.make("proj-server-canonical"),
    };
    harness.createProject.mockResolvedValue({
      _tag: "Success",
      value: { id: serverCreatedProject.id },
    });
    harness.waitForProject.mockResolvedValue(serverCreatedProject);

    const onResolved = vi.fn();
    using screen = render(
      <RepositoryScopePickerSheet
        projects={[repoA, repoB, partialDefaultMultiRoot, scratchProject]}
        tagRegistry={harness.tagRegistry!}
        environments={[{ environmentId: envA, label: "GM5pro", connected: true }]}
        initialTagFilter={null}
        onClose={vi.fn()}
        onResolved={onResolved}
      />,
    );

    const repoABtn = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="dipper-fe"]',
    )!;
    const repoBBtn = screen.container.querySelector<HTMLButtonElement>(
      'button[aria-label="beidou-api"]',
    )!;
    act(() => repoABtn.click());
    act(() => repoBBtn.click());

    const confirmBtn = Array.from(screen.container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Continue with 2 repositories"),
    )!;
    await act(async () => {
      confirmBtn.click();
    });

    expect(harness.createProject).toHaveBeenCalledTimes(1);
    expect(harness.waitForProject).toHaveBeenCalledWith(
      { environmentId: envA, projectId: serverCreatedProject.id },
      15_000,
    );
    expect(onResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "multi-repo",
        project: serverCreatedProject,
      }),
    );
  });

  it("reuses live multi-root workspaces in useTagQuickStart, clears cached attempts after success, and guards legacy server capabilities", async () => {
    const comboTagId = TagId.make("55555555-5555-4555-8555-555555555555");
    const scratchTagId = TagId.make("66666666-6666-4666-8666-666666666666");
    const registry = deriveMergedTagRegistry([
      {
        tags: [
          makeTag({
            id: comboTagId,
            name: "Combo",
            sortOrder: 0,
            draftScopeDefault: {
              mode: "repositories",
              repositoryKeys: [
                TrimmedNonEmptyString.make("github.com/org/dipper-fe"),
                TrimmedNonEmptyString.make("github.com/org/beidou-api"),
              ],
            },
          }),
          makeTag({
            id: scratchTagId,
            name: "Memo",
            sortOrder: 1,
            draftScopeDefault: { mode: "scratch" },
          }),
        ],
        repositoryTags: [
          makeBinding("github.com/org/dipper-fe", comboTagId),
          makeBinding("github.com/org/beidou-api", comboTagId),
        ],
      },
    ]);

    const onOpenPicker = vi.fn();
    const onResolved = vi.fn();
    let triggerQuickStart: ((tagId: TagId) => void) | null = null;

    function QuickStartProbe(props: { readonly projects: ReadonlyArray<EnvironmentProject> }) {
      triggerQuickStart = useTagQuickStart({
        projects: props.projects,
        tagRegistry: registry,
        environments: [{ environmentId: envA, label: "GM5pro", connected: true }],
        selectedEnvironmentId: envA,
        onOpenPicker,
        onResolved,
      });
      return null;
    }

    // 1. Reuses existing live multi-root workspace without calling createProject.
    {
      using _screen = render(
        <QuickStartProbe projects={[repoA, repoB, manualMultiRootCombo, scratchProject]} />,
      );
      act(() => triggerQuickStart!(comboTagId));
      expect(harness.createProject).not.toHaveBeenCalled();
      expect(onResolved).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "multi-repo", project: manualMultiRootCombo }),
      );
    }

    // 2. Creating a multi-repo workspace and later recreating it after deletion mints fresh IDs.
    onResolved.mockClear();
    onOpenPicker.mockClear();
    const createdFirst: EnvironmentProject = {
      ...manualMultiRootCombo,
      id: ProjectId.make("created-1"),
    };
    const createdSecond: EnvironmentProject = {
      ...manualMultiRootCombo,
      id: ProjectId.make("created-2"),
    };
    harness.createProject
      .mockResolvedValueOnce({ _tag: "Success", value: createdFirst })
      .mockResolvedValueOnce({ _tag: "Success", value: createdSecond });
    harness.waitForProject.mockResolvedValueOnce(createdFirst).mockResolvedValueOnce(createdSecond);

    {
      using _screen = render(<QuickStartProbe projects={[repoA, repoB, scratchProject]} />);
      await act(async () => {
        triggerQuickStart!(comboTagId);
        await Promise.resolve();
      });
      await act(async () => {
        triggerQuickStart!(comboTagId);
        await Promise.resolve();
      });
      expect(harness.createProject).toHaveBeenCalledTimes(2);
      const firstInput = harness.createProject.mock.calls[0]![0].input;
      const secondInput = harness.createProject.mock.calls[1]![0].input;
      expect(secondInput.projectId).not.toBe(firstInput.projectId);
      expect(secondInput.commandId).not.toBe(firstInput.commandId);
    }

    // 3. Legacy server omitting repositoryTags / multiRepositoryWorkspaces falls back to picker.
    harness.capabilities = {};
    onOpenPicker.mockClear();
    harness.openScratch.mockClear();
    harness.createProject.mockClear();
    {
      using _screen = render(<QuickStartProbe projects={[repoA, repoB, scratchProject]} />);
      act(() => triggerQuickStart!(scratchTagId));
      act(() => triggerQuickStart!(comboTagId));
      expect(harness.openScratch).not.toHaveBeenCalled();
      expect(harness.createProject).not.toHaveBeenCalled();
      expect(onOpenPicker).toHaveBeenCalledTimes(2);
    }
  });

  it("guards omitted repositoryTags and multiRepositoryWorkspaces and caps 16 repos in RepositoryScopePickerSheet", async () => {
    // Legacy server omits both repositoryTags and multiRepositoryWorkspaces.
    harness.capabilities = {};
    const onResolved = vi.fn();
    {
      using screen = render(
        <RepositoryScopePickerSheet
          projects={[repoA, repoB, scratchProject]}
          tagRegistry={harness.tagRegistry!}
          environments={[{ environmentId: envA, label: "GM5pro", connected: true }]}
          initialTagFilter={tagAId}
          onClose={vi.fn()}
          onResolved={onResolved}
        />,
      );
      const startBtn = Array.from(screen.container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Start without repository"),
      );
      expect(startBtn).toBeDefined();
      expect(screen.container.textContent).not.toContain("Start in #TagA");
      await act(async () => {
        startBtn!.click();
      });
      expect(onResolved).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "scratch", initialScratchTagIds: null }),
      );
    }

    // Without multiRepositoryWorkspaces, selecting a second repo replaces the first.
    {
      using screen = render(
        <RepositoryScopePickerSheet
          projects={[repoA, repoB, scratchProject]}
          tagRegistry={harness.tagRegistry!}
          environments={[{ environmentId: envA, label: "GM5pro", connected: true }]}
          initialTagFilter={null}
          onClose={vi.fn()}
          onResolved={vi.fn()}
        />,
      );
      const repoABtn = screen.container.querySelector<HTMLButtonElement>(
        'button[aria-label="dipper-fe"]',
      )!;
      const repoBBtn = screen.container.querySelector<HTMLButtonElement>(
        'button[aria-label="beidou-api"]',
      )!;
      act(() => repoABtn.click());
      act(() => repoBBtn.click());
      expect(repoABtn.getAttribute("aria-checked")).toBe("false");
      expect(repoBBtn.getAttribute("aria-checked")).toBe("true");
    }

    // With multiRepositoryWorkspaces enabled, selection caps at 16 repositories.
    harness.capabilities = { repositoryTags: true, multiRepositoryWorkspaces: true };
    const manyRepos = Array.from({ length: 17 }, (_, index) =>
      makeProject({
        environmentId: envA,
        id: ProjectId.make(`repo-cap-${index}`),
        title: `cap-repo-${index}`,
        workspaceRoot: `/work/cap-repo-${index}`,
      }),
    );
    {
      using screen = render(
        <RepositoryScopePickerSheet
          projects={[...manyRepos, scratchProject]}
          tagRegistry={harness.tagRegistry!}
          environments={[{ environmentId: envA, label: "GM5pro", connected: true }]}
          initialTagFilter={null}
          onClose={vi.fn()}
          onResolved={vi.fn()}
        />,
      );
      for (let index = 0; index < 17; index += 1) {
        const btn = screen.container.querySelector<HTMLButtonElement>(
          `button[aria-label="cap-repo-${index}"]`,
        )!;
        act(() => btn.click());
      }
      expect(
        screen.container
          .querySelector<HTMLButtonElement>('button[aria-label="cap-repo-16"]')!
          .getAttribute("aria-checked"),
      ).toBe("false");
      expect(screen.container.textContent).toContain("Continue with 16 repositories");
    }
  });

  it("applies tag preferred server and sub-repositories in RepositoryScopePickerSheet and falls back when missing", () => {
    const tagPrefId = TagId.make("tag-mobile-pref");
    const tagFallbackId = TagId.make("tag-mobile-fallback");
    const repoB1 = makeProject({
      environmentId: envB,
      id: ProjectId.make("proj-b-1"),
      title: "dcim-api",
      workspaceRoot: "/srv/dcim-api",
      repositoryIdentity: {
        canonicalKey: "github.com/org/dcim-api",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:org/dcim-api.git",
        },
      },
    });
    const repoB2 = makeProject({
      environmentId: envB,
      id: ProjectId.make("proj-b-2"),
      title: "dcim-web",
      workspaceRoot: "/srv/dcim-web",
      repositoryIdentity: {
        canonicalKey: "github.com/org/dcim-web",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:org/dcim-web.git",
        },
      },
    });
    const registry = deriveMergedTagRegistry([
      {
        tags: [
          makeTag({
            id: tagPrefId,
            name: "DCIM",
            color: "violet",
            sortOrder: 0,
            draftScopeDefault: {
              mode: "auto",
              preferredEnvironmentId: envB,
              repositoryKeys: [
                TrimmedNonEmptyString.make("github.com/org/dcim-api"),
                TrimmedNonEmptyString.make("github.com/org/dcim-web"),
              ],
            },
          }),
          makeTag({
            id: tagFallbackId,
            name: "Fallback",
            color: "amber",
            sortOrder: 1,
            draftScopeDefault: {
              mode: "auto",
              preferredEnvironmentId: envB,
              repositoryKeys: [
                TrimmedNonEmptyString.make("github.com/org/dipper-fe"),
                TrimmedNonEmptyString.make("github.com/org/missing"),
              ],
            },
          }),
        ],
        repositoryTags: [
          {
            repositoryKey: "github.com/org/dcim-api",
            tagId: tagPrefId,
            updatedAt: nowIso,
            updatedByEnvironmentId: envA,
            deletedAt: null,
          },
          {
            repositoryKey: "github.com/org/dcim-web",
            tagId: tagPrefId,
            updatedAt: nowIso,
            updatedByEnvironmentId: envA,
            deletedAt: null,
          },
          {
            repositoryKey: "github.com/org/dipper-fe",
            tagId: tagFallbackId,
            updatedAt: nowIso,
            updatedByEnvironmentId: envA,
            deletedAt: null,
          },
        ],
      },
    ]);

    using screen = render(
      <RepositoryScopePickerSheet
        projects={[repoA, repoB1, repoB2, scratchProject]}
        tagRegistry={registry}
        environments={[
          { environmentId: envA, label: "GM5pro", connected: true },
          { environmentId: envB, label: "GM3Pro", connected: true },
        ]}
        initialTagFilter={null}
        initialEnvironmentId={null}
        onClose={vi.fn()}
        onResolved={vi.fn()}
      />,
    );

    const dcimTagBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "DCIM",
    )!;
    act(() => dcimTagBtn.click());

    const envBBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "GM3Pro",
    )!;
    expect(envBBtn.getAttribute("aria-selected")).toBe("true");
    expect(
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="dcim-api"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="dcim-web"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");

    const fallbackTagBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Fallback",
    )!;
    act(() => fallbackTagBtn.click());

    const allEnvsBtn = Array.from(screen.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "All environments",
    )!;
    expect(allEnvsBtn.getAttribute("aria-selected")).toBe("true");
    expect(
      screen.container
        .querySelector<HTMLButtonElement>('button[aria-label="dipper-fe"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
  });
});
