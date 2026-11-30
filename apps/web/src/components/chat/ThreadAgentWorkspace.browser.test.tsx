import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { use } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { initializeI18n } from "../../i18n/initializeI18n";

const captured = vi.hoisted(() => ({
  sideThreadProps: [] as Array<Record<string, unknown>>,
  connectedEnvs: new Set<string>(),
}));

vi.mock(import("./SideThreadPane"), () => ({
  default: (props: Record<string, unknown>) => {
    captured.sideThreadProps.push(props);
    return (
      <div
        data-testid="mock-side-thread-pane"
        data-parent-env={(props.parentRef as { environmentId: string }).environmentId}
        data-parent-thread={(props.parentRef as { threadId: string }).threadId}
        data-thread-env={String(props.threadEnvironmentId ?? "")}
        data-surface-thread={(props.surface as { threadId: string }).threadId}
      >
        Side thread pane
      </div>
    );
  },
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId | null) =>
    id && captured.connectedEnvs.has(id)
      ? { environmentId: id, connection: { phase: "connected" } }
      : null) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => null) as never,
}));

import { ThreadAgentTabs } from "./ThreadAgentTabs";
import { ThreadAgentWorkspace } from "./ThreadAgentWorkspace";
import { ThreadAgentTabsContext } from "./threadAgentTabsContext";

const localEnv = EnvironmentId.make("local-env");
const remoteEnv = EnvironmentId.make("remote-env");
const parentThreadId = ThreadId.make("parent-thread");
const at = (iso: string) => DateTime.makeUnsafe(iso);

function makeSubagent(
  overrides: Omit<Partial<OrchestrationV2Subagent>, "id"> & { readonly id: string },
): OrchestrationV2Subagent {
  const { id, ...rest } = overrides;
  return {
    id: NodeId.make(id),
    threadId: parentThreadId,
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("root-1"),
    origin: "app_owned",
    createdBy: "user",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`child-${id}`),
    nativeTaskRef: null,
    prompt: "Check code",
    title: "Reviewer",
    model: "gpt-5.4",
    status: "completed",
    result: "Done",
    startedAt: at("2026-11-30T00:00:01.000Z"),
    completedAt: at("2026-11-30T00:00:02.000Z"),
    updatedAt: at("2026-11-30T00:00:02.000Z"),
    ...rest,
  };
}

const parentPanel = {
  hostRef: scopeThreadRef(localEnv, parentThreadId),
  panelRef: { current: null },
} as never;

function WorkspaceObserver({ onMembers }: { onMembers?: (ids: readonly string[]) => void }) {
  const workspace = use(ThreadAgentTabsContext);
  onMembers?.(workspace ? Array.from(workspace.members) : []);
  return (
    <div>
      <ThreadAgentTabs />
      {workspace?.detail}
    </div>
  );
}

it("keeps one tab selected across a user follow-up and hides both subagent node ids from the main timeline", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  initializeI18n(() => {});
  captured.sideThreadProps.length = 0;
  captured.connectedEnvs.clear();

  const childThreadId = ThreadId.make("child-shared");
  const run = {
    id: RunId.make("run-1"),
    status: "completed",
    ordinal: 1,
    startedAt: at("2026-11-30T00:00:00.000Z"),
  } as never;
  const initial = makeSubagent({
    id: "node-initial",
    childThreadId,
    title: "Review auth",
    status: "completed",
  });
  let latestMembers: readonly string[] = [];

  await using screen = await render(
    <ThreadAgentWorkspace
      parent={parentPanel}
      projection={{ runs: [run], subagents: [initial] }}
      status="idle"
    >
      <WorkspaceObserver onMembers={(ids) => (latestMembers = ids)} />
    </ThreadAgentWorkspace>,
  );

  const tab = screen.getByRole("tab", { name: /Review auth/ });
  await tab.click();
  await expect.element(tab).toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByTestId("mock-side-thread-pane")).toBeVisible();

  const followup = makeSubagent({
    id: "node-followup",
    childThreadId,
    title: "Review auth",
    status: "running",
    result: null,
    completedAt: null,
    startedAt: at("2026-11-30T00:00:05.000Z"),
    updatedAt: at("2026-11-30T00:00:05.000Z"),
  });

  await screen.rerender(
    <ThreadAgentWorkspace
      parent={parentPanel}
      projection={{ runs: [run], subagents: [initial, followup] }}
      status="idle"
    >
      <WorkspaceObserver onMembers={(ids) => (latestMembers = ids)} />
    </ThreadAgentWorkspace>,
  );

  const tabs = screen.container.querySelectorAll('[role="tab"]');
  expect(tabs).toHaveLength(2);
  await expect
    .element(screen.getByRole("tab", { name: /Review auth/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByTestId("mock-side-thread-pane")).toBeVisible();
  expect(latestMembers.toSorted()).toEqual(["node-followup", "node-initial"]);
});

it("keeps parentRef on the parent's environment when rendering a connected remote child thread", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  initializeI18n(() => {});
  captured.sideThreadProps.length = 0;
  captured.connectedEnvs.clear();
  captured.connectedEnvs.add(remoteEnv);

  const remoteThreadId = ThreadId.make("remote-child-thread");
  const run = {
    id: RunId.make("run-1"),
    status: "running",
    ordinal: 1,
    startedAt: at("2026-11-30T00:00:00.000Z"),
  } as never;
  const remoteAgent = makeSubagent({
    id: "node-remote",
    childThreadId: null,
    remoteChild: {
      environmentId: remoteEnv,
      label: "Remote VPS",
      threadId: remoteThreadId,
    },
    title: "Remote worker",
    status: "running",
    result: null,
    completedAt: null,
  });

  await using screen = await render(
    <ThreadAgentWorkspace
      parent={parentPanel}
      projection={{ runs: [run], subagents: [remoteAgent] }}
      status="running"
    >
      <WorkspaceObserver />
    </ThreadAgentWorkspace>,
  );

  await screen.getByRole("tab", { name: /Remote worker/ }).click();
  const pane = screen.getByTestId("mock-side-thread-pane");
  await expect.element(pane).toBeVisible();
  await expect.element(pane).toHaveAttribute("data-parent-env", localEnv);
  await expect.element(pane).toHaveAttribute("data-parent-thread", parentThreadId);
  await expect.element(pane).toHaveAttribute("data-thread-env", remoteEnv);
  await expect.element(pane).toHaveAttribute("data-surface-thread", remoteThreadId);
});
