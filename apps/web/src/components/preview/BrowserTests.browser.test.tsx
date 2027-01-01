import {
  EnvironmentId,
  ThreadId,
  type BrowserTestCommand,
  type BrowserTestRun,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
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
