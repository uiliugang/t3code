import { EnvironmentId, ProjectId, WorkItemId } from "@t3tools/contracts";
import type * as React from "react";
import { expect, it, vi } from "vite-plus/test";

const ENV = EnvironmentId.make("env:local");
const OTHER_ENV = EnvironmentId.make("env:remote");
const PROJECT = ProjectId.make("proj:1");

const queryState = vi.hoisted(() => ({ isPending: true }));

const noop = () => {};

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
// The permission/config atoms resolve through the app registry, which this test does not build.
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => false) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProjects: (() => []) as never,
  useThreadShells: (() => []) as never,
  useServerConfigs: (() => new Map()) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useConnectedEnvironmentIds: (() => [ENV, OTHER_ENV]) as never,
  useEnvironments: (() => ({ environments: [] })) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  // Cold start: the ledger has no loaded items yet, which used to hand the deep-link effect a new
  // empty array on every render.
  useEnvironmentQuery: (() => ({
    data: null,
    isPending: queryState.isPending,
    error: null,
    refresh: noop,
  })) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => ({
  ...(await importOriginal()),
  primaryServerKeybindingsAtom: {} as never,
  serverEnvironment: {
    workItemsLive: () => ({}),
    mutateWorkItem: { permissionAtom: () => ({}) },
    refreshWorkItemDelivery: { permissionAtom: () => ({}) },
    configValueAtom: () => ({}),
  } as never,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => ({ _tag: "Success" })) as never,
}));
vi.mock(import("../../hooks/useMediaQuery"), async (importOriginal) => ({
  ...(await importOriginal()),
  useMediaQuery: (() => false) as never,
}));
vi.mock(import("../../panelAnimations"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePanelAnimationSettings: (() => ({ active: false, durationMs: 0 })) as never,
  usePanelPresence: ((open: boolean, value: unknown) => ({ present: open, value })) as never,
}));
// The tab shell and detail panels are covered elsewhere; these cases assert which surface the
// ledger's deep links open and close.
vi.mock(import("../RightPanelTabs"), () => ({
  RightPanelTabs: ({ children }: { readonly children?: React.ReactNode }) => (
    <div data-testid="right-panel">{children}</div>
  ),
}));
vi.mock(import("../requirements/RequirementBoardActions"), () => ({
  RequirementCreateMenu: () => <div />,
}));
vi.mock(import("../requirements/IssueCreateDialog"), () => ({
  IssueCreateDialog: () => <div />,
  TrackerCreateDialog: () => <div />,
}));
vi.mock(import("../requirements/IssueDetailPanel"), () => ({
  IssueDetailPanel: () => <div />,
}));
vi.mock(import("../issue/IssueDetailPanel"), () => ({
  IssueDetailPanel: () => <div />,
}));
vi.mock(import("../work-items/WorkItemsPage"), () => ({
  WorkItemDetailPanel: () => <div />,
}));
vi.mock(import("../issue/IssuesPage"), () => ({
  TrackerIssuesView: () => <div />,
}));
vi.mock(import("../pullRequest/PullRequestDetailPanel"), () => ({
  PullRequestDetailPanel: () => <div />,
}));
import { render } from "../../../test/render";
import {
  REQUIREMENTS_PANEL_REF,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import type { BotSearch } from "../../routes/_chat.bot";
import { BotLedgerView } from "./BotLedgerView";

function renderLedger(search: BotSearch) {
  return render(
    <BotLedgerView environmentId={ENV} search={search} updateSearch={noop} onBack={noop} />,
  );
}

function resetLedgerState() {
  queryState.isPending = true;
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    terminalObservationsByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
}

it("opens a work item deep link without looping while the ledger is still loading", async () => {
  resetLedgerState();
  await using _screen = await renderLedger({ workItemId: WorkItemId.make("wi-ones-active") });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toMatchObject({ kind: "work-item", workItemId: "wi-ones-active" });
});

it("closes a stale drawer when an issue URL resolves to nothing", async () => {
  resetLedgerState();
  queryState.isPending = false;
  useRightPanelStore.getState().openWorkItem(REQUIREMENTS_PANEL_REF, {
    environmentId: ENV,
    workItemId: "stale-item",
  });

  await using _screen = await renderLedger({ issueUrl: "https://example.com/not-an-issue" });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toBeNull();
});

it("closes a stale drawer left by an unscoped Linear issue link", async () => {
  resetLedgerState();
  useRightPanelStore.getState().openWorkItem(REQUIREMENTS_PANEL_REF, {
    environmentId: ENV,
    workItemId: "stale-item",
  });

  await using _screen = await renderLedger({
    issueId: "ABC-1",
    issueProjectId: PROJECT,
    issueProvider: "linear",
  });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toBeNull();
});

it("opens a cross-environment issue URL as an issue instead of borrowing this ledger's items", async () => {
  resetLedgerState();
  await using _screen = await renderLedger({
    issueUrl: "https://github.com/acme/repo/issues/17",
    issueProjectId: PROJECT,
    detailEnvironmentId: OTHER_ENV,
  });

  expect(
    selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      REQUIREMENTS_PANEL_REF,
    ),
  ).toMatchObject({ kind: "issue", environmentId: OTHER_ENV, key: "17" });
});
