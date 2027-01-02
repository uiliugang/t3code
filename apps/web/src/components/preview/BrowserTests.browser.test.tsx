import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ThreadId,
  type BrowserTestCommand,
  type BrowserTestResult,
  type BrowserTestRun,
} from "@t3tools/contracts";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { useComposerDraftStore } from "~/composerDraftStore";
import { environmentThreadShells } from "~/state/threads";
import { render } from "../../../test/render";
import { ProjectTests } from "./BrowserTests";

it("isolates retries from both the selected version's secret and previous run values", async () => {
  const previous: BrowserTestRun = {
    runId: "first",
    origin: "https://old.invalid",
    test: {
      id: "theme",
      name: "Theme",
      version: 1,
      start: "https://example.invalid/path",
      steps: [{ kind: "fill", target: "#name", value: "{{NAME}}" }],
      timeout: 1,
      parameters: [{ name: "NAME", kind: "required", value: "" }],
    },
    parameters: { NAME: "old input" },
    source: "manual",
    actor: "human",
    status: "unknown",
    started: 0,
    attempt: 1,
    completed: 0,
    page: "",
    build: "",
    requested: "",
    reason: "",
  };
  const current = {
    ...previous.test,
    version: 2,
    parameters: [{ name: "NAME", kind: "secret" as const, value: "" }],
  };
  const runs: BrowserTestCommand["action"][] = [];
  const send = async (action: BrowserTestCommand["action"]) => {
    if (action.kind === "run") runs.push(action);
    return AsyncResult.success({ tests: [current], runs: [previous] });
  };
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  await using screen = await render(
    <ProjectTests title="Project" send={send} threadRef={threadRef} tabId={null} url="" />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Project tests" }));
  await userEvent.click(page.getByRole("button", { name: "Theme · v2" }));
  await userEvent.fill(page.getByLabelText("NAME · secret"), "only-for-v2");
  await userEvent.click(page.getByText(/^Theme · v1 · manual/));
  const retry = page.getByRole("button", { name: "Retry original version" });
  await userEvent.click(retry);
  expect(runs).toEqual([]);
  const field = page.getByLabelText("NAME · required");
  const confirm = page.getByRole("button", { name: "Confirm" });
  await expect.element(page.getByText("https://old.invalid/path", { exact: true })).toBeVisible();
  await expect.element(field).toHaveValue("");
  await expect.element(confirm).toBeDisabled();
  await userEvent.fill(field, "discarded");
  await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
  await userEvent.click(retry);
  await expect.element(field).toHaveValue("");
  await userEvent.fill(field, "new input");
  await userEvent.click(confirm);
  expect(runs).toEqual([
    expect.objectContaining({
      previous: previous.runId,
      version: 1,
      origin: previous.origin,
      values: { NAME: "new input" },
    }),
  ]);
});

const failedRun: BrowserTestRun = {
  runId: "run-1",
  origin: "https://example.invalid",
  test: {
    id: "theme",
    name: "Theme",
    version: 1,
    start: "https://example.invalid/settings",
    steps: [
      { kind: "click", target: "#toggle", value: "" },
      { kind: "reload", target: "", value: "" },
      { kind: "value", target: "#theme", value: "dark" },
    ],
    timeout: 1,
    parameters: [],
  },
  parameters: {},
  source: "manual",
  actor: "human",
  status: "assertion",
  started: 0,
  attempt: 1,
  completed: 2,
  page: "https://example.invalid/settings?token=secret-query",
  build: "H2",
  requested: "",
  reason: "Mismatch.",
  actual: "light",
  ended: 1200,
};

it("appends a redacted summary and result link to the selected thread draft without sending", async () => {
  const environmentId = EnvironmentId.make("env");
  const current = ThreadId.make("thread");
  const target = ThreadId.make("target");
  const shell = (threadId: ThreadId, title: string, updatedAt: string) =>
    ({ environmentId, id: threadId, title, updatedAt, archivedAt: null, deletedAt: null }) as never;
  const shells = [
    shell(target, "Target thread", "2026-01-01T00:00:02.000Z"),
    shell(current, "Current thread", "2026-01-01T00:00:01.000Z"),
  ];
  const visibleThreads = environmentThreadShells.visibleThreadShellsAtom;
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(visibleThreads, shells)],
  });
  registry.mount(visibleThreads);
  const actions: BrowserTestCommand["action"][] = [];
  const send = async (action: BrowserTestCommand["action"]) => {
    actions.push(action);
    return AsyncResult.success({ tests: [failedRun.test], runs: [failedRun] });
  };
  const threadRef = { environmentId, threadId: current };
  const targetRef = { environmentId, threadId: target };
  useComposerDraftStore.getState().setPrompt(targetRef, "请排查");
  try {
    await using screen = await render(
      <RegistryContext value={registry}>
        <ProjectTests title="Project" send={send} threadRef={threadRef} tabId={null} url="" />
      </RegistryContext>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Project tests" }));
    await userEvent.click(page.getByText(/^Theme · v1 · manual/));
    await userEvent.click(page.getByRole("combobox", { name: "Choose a thread" }));
    await userEvent.click(page.getByRole("option", { name: "Target thread" }));
    await userEvent.click(page.getByRole("button", { name: "Add to selected draft" }));
    const draft = useComposerDraftStore.getState().getComposerDraft(targetRef)?.prompt ?? "";
    expect(actions.at(-1)).toEqual({ kind: "list", runId: "run-1" });
    expect(draft.startsWith("请排查\n\n")).toBe(true);
    expect(draft).toContain("Theme v1 · assertion · run-1");
    expect(draft).toContain("env · https://example.invalid · H2 · manual human");
    expect(draft).toContain("1. ✓ click #toggle");
    expect(draft).toContain("2. ✓ reload");
    expect(draft).toContain("3. × value #theme dark");
    expect(draft).toContain("Expected: dark");
    expect(draft).toContain("Actual: light");
    expect(draft).toContain("Screenshot and console omitted because they may contain credentials.");
    expect(draft).toContain("/threads/env/thread?browserTestRun=run-1");
    expect(draft).not.toContain("secret-query");
    expect(actions.some((action) => action.kind === "run")).toBe(false);
  } finally {
    registry.dispose();
    useComposerDraftStore.getState().setPrompt(targetRef, "");
  }
});

it("rechecks access through the server when a result link opens", async () => {
  const actions: BrowserTestCommand["action"][] = [];
  const send = async (
    action: BrowserTestCommand["action"],
  ): Promise<AtomCommandResult<BrowserTestResult, unknown>> => {
    actions.push(action);
    return AsyncResult.failure(Cause.fail(new Error("Permission denied")));
  };
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  await using screen = await render(
    <ProjectTests
      title="Project"
      send={send}
      threadRef={threadRef}
      tabId={null}
      url=""
      deepLinkRunId="run-1"
    />,
  );
  void screen;
  await expect.element(page.getByRole("alert")).toHaveTextContent("Permission denied");
  expect(actions).toEqual([{ kind: "list", runId: "run-1" }]);
});

it("opens the linked result with its failure evidence after loading it again", async () => {
  const actions: BrowserTestCommand["action"][] = [];
  const send = async (action: BrowserTestCommand["action"]) => {
    actions.push(action);
    return AsyncResult.success({ tests: [failedRun.test], runs: [failedRun] });
  };
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  await using screen = await render(
    <ProjectTests
      title="Project"
      send={send}
      threadRef={threadRef}
      tabId={null}
      url=""
      deepLinkRunId="run-1"
      readOnly
    />,
  );
  void screen;
  await expect.element(page.getByText(/Actual: light/)).toBeVisible();
  expect(page.getByRole("button", { name: "Retry original version" }).query()).toBeNull();
  expect(page.getByRole("button", { name: "New test" }).query()).toBeNull();
  expect(actions).toEqual([{ kind: "list", runId: "run-1" }]);
});

it("redacts secret inputs and sensitive evidence from the draft summary", async () => {
  const run: BrowserTestRun = {
    ...failedRun,
    runId: "run-secret",
    test: {
      ...failedRun.test,
      parameters: [{ name: "PASSWORD", kind: "secret", value: "" }],
      steps: [
        { kind: "fill", target: "#password", value: "{{PASSWORD}}" },
        failedRun.test.steps[1]!,
        failedRun.test.steps[2]!,
      ],
    },
    parameters: { PASSWORD: "hunter2" },
    page: "https://example.invalid/settings?token=secret-query",
    reason: "Password mismatch hunter2",
    actual: "hunter2",
  };
  const send = async () => AsyncResult.success({ tests: [run.test], runs: [run] });
  const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  useComposerDraftStore.getState().setPrompt(threadRef, "");
  try {
    await using screen = await render(
      <ProjectTests title="Project" send={send} threadRef={threadRef} tabId={null} url="" />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Project tests" }));
    await userEvent.click(page.getByText(/^Theme · v1 · manual/));
    await userEvent.click(page.getByRole("button", { name: "Add to current draft" }));
    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "";
    expect(draft).not.toContain("hunter2");
    expect(draft).not.toContain("secret-query");
    expect(draft).toContain("[redacted]");
    expect(draft).toContain("https://example.invalid");
  } finally {
    useComposerDraftStore.getState().setPrompt(threadRef, "");
  }
});
