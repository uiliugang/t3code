import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { privacyThreadAlias } from "../../privacy/privacyDisplay";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { V2LifecycleRow } from "./V2LifecycleRow";

const environmentId = EnvironmentId.make("environment");
const parentThreadId = ThreadId.make("parent-thread");
const createdThreadId = ThreadId.make("created-thread");
const realTitle = "SENTINEL CREATED THREAD TITLE";
const alias = privacyThreadAlias({ environmentId, id: createdThreadId });

const item = {
  type: "thread_created",
  id: "item-1",
  threadId: parentThreadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: realTitle,
  startedAt: null,
  completedAt: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
  targetThreadId: createdThreadId,
  targetRunId: null,
  targetProviderInstanceId: "provider",
  targetModel: "model",
} as never;

function renderRow(resourceSummary: boolean) {
  return render(
    <V2LifecycleRow
      item={item}
      environmentId={environmentId}
      resourceSummary={resourceSummary}
      runs={[]}
      onOpenThread={() => {}}
    />,
  );
}

it("shows an alias instead of the created thread title in the resource summary", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await renderRow(true);

  expect(screen.container.textContent).not.toContain(realTitle);
  expect(screen.container.textContent).toContain(alias);
  expect(screen.getByRole("button").element().getAttribute("aria-label")).toBe(`Open ${alias}`);
});

it("shows an alias instead of the created thread title in the work log row", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await renderRow(false);

  expect(screen.container.textContent).not.toContain(realTitle);
  expect(screen.container.textContent).toContain(alias);
  expect(screen.getByRole("button").element().getAttribute("aria-label")).toBe(`Open ${alias}`);
});
