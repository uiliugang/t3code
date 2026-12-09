import {
  EnvironmentId,
  ThreadId,
  type PreviewHandoffState,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PreviewHandoffBanner } from "./PreviewHandoffBanner";

const mocks = vi.hoisted(() => ({
  resolveHandoff: vi.fn(async (_input: unknown): Promise<unknown> => undefined),
}));

vi.mock(import("~/state/preview"), async (original) => ({
  ...(await original()),
  previewEnvironment: {
    resolveHandoff: {
      label: "preview resolve handoff",
      permissionAtom: () => Atom.make(true),
    },
  } as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => async (input: unknown) => {
    await mocks.resolveHandoff(input);
    return { _tag: "Success", value: { resolved: true } };
  }) as never,
}));

const THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};

const handoff: PreviewHandoffState = {
  id: "handoff-1",
  kind: "login",
  reason: "Sign in to finish the order.",
  requestedAt: "2026-07-13T00:00:00.000Z",
};

const snapshot = (overrides: Partial<PreviewSessionSnapshot> = {}): PreviewSessionSnapshot => ({
  threadId: "thread-1",
  tabId: "tab-1",
  navStatus: { _tag: "Success", url: "https://example.com/", title: "Example" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-07-13T00:00:00.000Z",
  handoff,
  ...overrides,
});

describe("PreviewHandoffBanner", () => {
  it("shows the handoff kind and reason", async () => {
    mocks.resolveHandoff.mockClear();
    await using _screen = await render(
      <PreviewHandoffBanner threadRef={THREAD_REF} snapshot={snapshot()} />,
    );

    await expect.element(page.getByText("Sign-in required")).toBeVisible();
    await expect.element(page.getByText(/Sign in to finish the order\./)).toBeVisible();
  });

  it("asks the user to finish the step in Zen Browser for extension tabs", async () => {
    await using _screen = await render(
      <PreviewHandoffBanner
        threadRef={THREAD_REF}
        snapshot={snapshot({ backendKind: "extension" })}
      />,
    );

    await expect
      .element(page.getByText(/Complete it in the matching tab in Zen Browser/))
      .toBeVisible();
  });

  it("hands the tab back when done", async () => {
    mocks.resolveHandoff.mockClear();
    await using _screen = await render(
      <PreviewHandoffBanner threadRef={THREAD_REF} snapshot={snapshot()} />,
    );

    await userEvent.click(page.getByRole("button", { name: "Done, hand back to agent" }));

    expect(mocks.resolveHandoff).toHaveBeenCalledWith({
      environmentId: "environment-1",
      input: { threadId: "thread-1", tabId: "tab-1", outcome: "resumed" },
    });
  });

  it("cancels the handoff", async () => {
    mocks.resolveHandoff.mockClear();
    await using _screen = await render(
      <PreviewHandoffBanner threadRef={THREAD_REF} snapshot={snapshot()} />,
    );

    await userEvent.click(page.getByRole("button", { name: "Cancel" }));

    expect(mocks.resolveHandoff).toHaveBeenCalledWith({
      environmentId: "environment-1",
      input: { threadId: "thread-1", tabId: "tab-1", outcome: "cancelled" },
    });
  });

  it("renders nothing without a handoff", async () => {
    await using screen = await render(
      <PreviewHandoffBanner threadRef={THREAD_REF} snapshot={snapshot({ handoff: null })} />,
    );

    expect(screen.container.textContent).toBe("");
  });
});
