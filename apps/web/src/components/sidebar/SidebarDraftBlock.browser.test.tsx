import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { privacyAliasCode } from "../../privacy/privacyAliases";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { SidebarDraftBlock, useSidebarDrafts } from "./SidebarDraftBlock";
import { DEFAULT_SIDEBAR_ROW_LAYOUT } from "./sidebarRowLayout";

const NO_TERMINAL_LABELS: ReadonlyMap<string, string> = new Map();

function DraftBlock(props: {
  routeDraftId?: string | null;
  terminalLabels?: ReadonlyMap<string, string>;
  projectGroupKeyByRefKey?: ReadonlyMap<string, string>;
}) {
  const routeDraftId = props.routeDraftId ?? null;
  const terminalLabels = props.terminalLabels ?? NO_TERMINAL_LABELS;
  const { draftIds, routeDraftComposer } = useSidebarDrafts(
    null,
    null,
    routeDraftId,
    terminalLabels,
  );
  return (
    <SidebarDraftBlock
      draftIds={draftIds}
      routeDraftComposer={routeDraftComposer}
      terminalLabels={terminalLabels}
      jumpLabelByDraftId={null}
      projectByKey={new Map()}
      projectDisplayNameByKey={new Map()}
      {...(props.projectGroupKeyByRefKey
        ? { projectGroupKeyByRefKey: props.projectGroupKeyByRefKey }
        : {})}
      routeDraftId={routeDraftId}
      layout={DEFAULT_SIDEBAR_ROW_LAYOUT}
      onNavigateToDraft={vi.fn()}
      onDraftContextMenu={vi.fn()}
    />
  );
}

it("keeps draft previews current through edits, promotion and removal", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-preview-environment");
  const projectRef = scopeProjectRef(environmentId, ProjectId.make("draft-preview-project"));
  const draftId = DraftId.make("draft-preview");
  const threadId = ThreadId.make("draft-preview-thread");
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="draft-block" onRender={onRender}>
      <ul>
        <DraftBlock />
      </ul>
    </Profiler>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).not.toBeInTheDocument();

  await act(() => {
    initial.setProjectDraftThreadId(projectRef, draftId, { threadId });
    initial.setPrompt(draftId, "First draft preview");
  });
  await expect.element(row).toHaveAccessibleName("First draft preview, Unsent draft");

  const rendersBeforeOtherComposer = onRender.mock.calls.length;
  await act(() =>
    initial.setPrompt(scopeThreadRef(environmentId, ThreadId.make("other")), "Other composer"),
  );
  expect(onRender).toHaveBeenCalledTimes(rendersBeforeOtherComposer);
  await act(() => initial.setPrompt(draftId, "Updated draft preview"));
  await expect.element(row).toHaveAccessibleName("Updated draft preview, Unsent draft");

  const quote = "Cache the parsed config per worktree.";
  const citation = formatAssistantCitationForComposer({
    version: 1,
    environmentId,
    threadId: ThreadId.make("source-thread"),
    messageId: MessageId.make("source-message"),
    text: quote,
    start: 0,
    end: quote.length,
    prefix: "",
    suffix: "",
  });
  await act(() => initial.setPrompt(draftId, `${citation}Why per worktree?`));
  await expect.element(row).toHaveAccessibleName(`${quote} Why per worktree?, Unsent draft`);

  await act(() => initial.markDraftThreadPromoting(draftId));
  await expect.element(row).not.toBeInTheDocument();
  await act(() => initial.clearDraftThread(draftId));

  const nextDraftId = DraftId.make("next-draft-preview");
  await act(() => {
    initial.setProjectDraftThreadId(projectRef, nextDraftId, { threadId: ThreadId.make("next") });
    initial.setPrompt(nextDraftId, "Next draft preview");
  });
  await expect.element(row).toHaveAccessibleName("Next draft preview, Unsent draft");
  await act(() => initial.clearDraftThread(nextDraftId));
  await expect.element(row).not.toBeInTheDocument();
});

it("lists empty drafts by terminal label while their terminal exists, active or not", async () => {
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-terminal-environment");
  const terminalDraftId = DraftId.make("draft-with-terminal");
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("terminal-project")),
    terminalDraftId,
    { threadId: ThreadId.make("terminal-thread") },
  );
  initial.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("idle-project")),
    DraftId.make("draft-without-terminal"),
    { threadId: ThreadId.make("idle-thread") },
  );

  const terminalLabels = new Map([[`${environmentId}:terminal-thread`, "dev"]]);
  const block = (routeDraftId: string | null) => (
    <ul>
      <DraftBlock routeDraftId={routeDraftId} terminalLabels={terminalLabels} />
    </ul>
  );
  await using screen = await render(block(terminalDraftId));
  const rows = screen.getByTestId("sidebar-draft-row");
  await expect.element(rows).toHaveAccessibleName("dev, Unsent draft");
  expect(rows.elements()).toHaveLength(1);

  await screen.rerender(block(null));
  await expect.element(rows).toHaveAccessibleName("dev, Unsent draft");
  expect(rows.elements()).toHaveLength(1);
});

it("aliases an ad hoc multi-project draft group, then restores its title when privacy turns off", async () => {
  using _privacy = { [Symbol.dispose]: () => setPrivacyModeEnabled(false) };
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-privacy-environment");
  const firstProject = ProjectId.make("draft-privacy-first");
  const secondProject = ProjectId.make("draft-privacy-second");
  const draftId = DraftId.make("draft-privacy");
  await act(() => {
    initial.setProjectDraftThreadId(scopeProjectRef(environmentId, firstProject), draftId, {
      threadId: ThreadId.make("draft-privacy-thread"),
      selectedProjectIds: [firstProject, secondProject],
      groupTitle: "Frontend + API",
    });
    initial.setPrompt(draftId, "Grouped draft");
  });
  const groupKey = "repository:frontend";
  const groupKeyByRefKey = new Map([
    [`${environmentId}:${firstProject}`, groupKey],
    [`${environmentId}:${secondProject}`, groupKey],
  ]);
  await using screen = await render(
    <ul>
      <DraftBlock projectGroupKeyByRefKey={groupKeyByRefKey} />
    </ul>,
  );
  const row = screen.getByTestId("sidebar-draft-row");
  await expect.element(row).toHaveAccessibleName("Grouped draft, Unsent draft, Frontend + API");

  await act(() => setPrivacyModeEnabled(true));
  const alias = `Project ${privacyAliasCode(groupKey)}`;
  await expect.element(row).toHaveAccessibleName(`Grouped draft, Unsent draft, ${alias}`);
  expect(screen.container.textContent).not.toContain("Frontend + API");

  await act(() => setPrivacyModeEnabled(false));
  await expect.element(row).toHaveAccessibleName("Grouped draft, Unsent draft, Frontend + API");
});

it("aliases ad hoc drafts with the same base project but different members apart", async () => {
  using _privacy = { [Symbol.dispose]: () => setPrivacyModeEnabled(false) };
  const initial = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initial, true),
  };
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  const environmentId = EnvironmentId.make("draft-cross-group-environment");
  const primaryProject = ProjectId.make("draft-cross-primary");
  const secondProject = ProjectId.make("draft-cross-second");
  const thirdProject = ProjectId.make("draft-cross-third");
  const primaryRef = scopeProjectRef(environmentId, primaryProject);
  const firstDraftId = DraftId.make("draft-cross-with-second");
  const secondDraftId = DraftId.make("draft-cross-with-third");
  // Each ad hoc combination stores its own logical key, as `deriveAdhocGroupLogicalKey` does.
  const firstLogicalKey = `${environmentId}:adhoc-group:["/repo/a",["/repo/a","/repo/b"]]`;
  const secondLogicalKey = `${environmentId}:adhoc-group:["/repo/a",["/repo/a","/repo/c"]]`;
  await act(() => {
    initial.setLogicalProjectDraftThreadId(firstLogicalKey, primaryRef, firstDraftId, {
      threadId: ThreadId.make("draft-cross-thread-second"),
      selectedProjectIds: [primaryProject, secondProject],
      groupTitle: "Frontend + API",
    });
    initial.setPrompt(firstDraftId, "First grouped draft");
    initial.setLogicalProjectDraftThreadId(secondLogicalKey, primaryRef, secondDraftId, {
      threadId: ThreadId.make("draft-cross-thread-third"),
      selectedProjectIds: [primaryProject, thirdProject],
      groupTitle: "Frontend + Web",
    });
    initial.setPrompt(secondDraftId, "Second grouped draft");
  });
  // The three projects belong to different logical groups, so neither combination shares one.
  const groupKeyByRefKey = new Map([
    [`${environmentId}:${primaryProject}`, "repository:frontend"],
    [`${environmentId}:${secondProject}`, "repository:api"],
    [`${environmentId}:${thirdProject}`, "repository:web"],
  ]);
  await using screen = await render(
    <ul>
      <DraftBlock projectGroupKeyByRefKey={groupKeyByRefKey} />
    </ul>,
  );
  const rows = screen.getByTestId("sidebar-draft-row");
  expect(rows.elements()).toHaveLength(2);
  expect(screen.container.textContent).toContain("Frontend + API");
  expect(screen.container.textContent).toContain("Frontend + Web");

  await act(() => setPrivacyModeEnabled(true));
  const firstAlias = `Project ${privacyAliasCode(firstLogicalKey)}`;
  const secondAlias = `Project ${privacyAliasCode(secondLogicalKey)}`;
  expect(firstAlias).not.toBe(secondAlias);
  expect(screen.container.textContent).toContain(firstAlias);
  expect(screen.container.textContent).toContain(secondAlias);
  expect(screen.container.textContent).not.toContain("Frontend + API");
  expect(screen.container.textContent).not.toContain("Frontend + Web");

  await act(() => setPrivacyModeEnabled(false));
  expect(screen.container.textContent).toContain("Frontend + API");
  expect(screen.container.textContent).toContain("Frontend + Web");
});
