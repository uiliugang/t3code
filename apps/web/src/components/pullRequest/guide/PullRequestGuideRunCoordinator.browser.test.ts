import type { AnyRouter } from "@tanstack/react-router";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { setPrivacyModeEnabled } from "~/privacy/privacyMode";
import { stubGlobal } from "../../../../test/render";
import { guideRunKey, useGuideRunStore } from "./guideRunStore";
import { startGuideRunNotifications } from "./PullRequestGuideRunCoordinator";

const guides = vi.hoisted(() => ({
  family: null as unknown as (key: string) => unknown,
}));

vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      reviewGuide: ((target: { environmentId: string; input: PullRequestRef }) =>
        guides.family(`${target.environmentId}:${target.input.number}`)) as never,
    },
  };
});

vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  getClientSettings: (() => ({ notificationMode: "notifications" })) as never,
}));

const guideAtom = Atom.family((_key: string) =>
  Atom.make<AsyncResult.AsyncResult<PullRequestReviewGuideResult, never>>(AsyncResult.initial()),
);
guides.family = guideAtom;

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  readonly close = vi.fn();
  readonly tag: string;
  constructor(
    readonly title: string,
    options: NotificationOptions,
  ) {
    super();
    this.tag = options.tag ?? "";
    TestNotification.sent.push(this);
  }
}

const environmentId = EnvironmentId.make("env-privacy");
const reference = (number: number): PullRequestRef => ({
  projectId: ProjectId.make("project-privacy"),
  repository: "acme/app",
  number,
});
const running = {
  guide: null,
  run: { _tag: "Running" },
} as unknown as PullRequestReviewGuideResult;
const settled = (generatedAt: string) =>
  ({ guide: { generatedAt }, run: null }) as unknown as PullRequestReviewGuideResult;
// A fixed epoch keeps the unseen-run window deterministic.
const SINCE = Date.parse("2026-10-01T00:00:00.000Z");

function setup() {
  useGuideRunStore.setState({ watches: {} });
  TestNotification.sent = [];
  TestNotification.permission = "granted";
  const registry = AtomRegistry.make();
  const stop = startGuideRunNotifications(registry, {
    navigate: vi.fn(),
  } as unknown as AnyRouter);
  const watch = (number: number) =>
    useGuideRunStore.getState().watch({
      environmentId,
      reference: reference(number),
      title: null,
      previousGuideAt: null,
      previousFailedAt: null,
      since: SINCE,
    });
  return {
    registry,
    stop,
    watch,
    [Symbol.dispose]() {
      stop();
      registry.dispose();
      useGuideRunStore.setState({ watches: {} });
    },
  };
}

it("closes a shown review-guide notification when privacy mode turns on and stays quiet", () => {
  using app = setup();
  using _notification = stubGlobal("Notification", TestNotification);
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using _focus = { [Symbol.dispose]: () => focus.mockRestore() };
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  using _visibility = { [Symbol.dispose]: () => visibility.mockRestore() };
  using _privacy = {
    [Symbol.dispose]() {
      setPrivacyModeEnabled(false);
    },
  };

  const atom = guideAtom(`${environmentId}:1`);
  app.watch(1);
  app.registry.set(atom, AsyncResult.success(running));
  app.registry.set(atom, AsyncResult.success(settled("2026-10-01T00:00:00.000Z")));

  const [shown] = TestNotification.sent;
  expect(shown?.title).toBe("Review guide ready");
  expect(shown?.tag).toBe(`guide:${guideRunKey(environmentId, reference(1))}`);

  setPrivacyModeEnabled(true);
  expect(shown?.close).toHaveBeenCalledOnce();

  const guarded = guideAtom(`${environmentId}:2`);
  app.watch(2);
  app.registry.set(guarded, AsyncResult.success(running));
  app.registry.set(guarded, AsyncResult.success(settled("2026-10-02T00:00:00.000Z")));
  expect(TestNotification.sent).toHaveLength(1);
});
