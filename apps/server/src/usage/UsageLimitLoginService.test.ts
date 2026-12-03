import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { ServerBrowser } from "../preview/ServerBrowser.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageLimitSources } from "./UsageLimitSources.ts";
import * as Login from "./UsageLimitLoginService.ts";
import { usageLimitLoginProfile, usageLimitLoginUrls } from "./usageLimitLoginTargets.ts";

const sourceId = UsageLimitSourceId.make("quota");
const config = {
  kind: "http",
  url: "https://quota.test/usage",
  managementKey: "",
  enabled: true,
  cookieDomains: ["https://login.test/sign-in"],
} as const;
const start = {
  action: "start",
  sourceId,
  accountId: "api",
  url: "https://login.test/sign-in",
} as const;

const setup = Effect.gen(function* () {
  const closed = yield* Deferred.make<void>();
  const refreshed = yield* Deferred.make<void>();
  const refreshes = yield* Ref.make(0);
  const recovered = yield* Ref.make(false);
  const source = Effect.gen(function* () {
    const ok = yield* Ref.get(recovered);
    return [
      {
        id: sourceId,
        kind: "http",
        label: "Quota",
        checkedAt: "2026-12-03T00:00:00Z",
        accounts: [],
        quotaAccounts: [
          {
            id: "api",
            label: "Claude API",
            status: ok ? "ok" : "needs_auth",
            windows: ok ? [{ id: "daily", kind: "other", label: "Daily", usedPercent: 40 }] : [],
          },
        ],
      },
    ] satisfies UsageLimitSourceSnapshot[];
  });
  const login = yield* Login.make.pipe(
    Effect.provide([
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          usageLimitSources: { [sourceId]: config },
        }),
      }),
      Layer.mock(UsageLimitSources)({
        current: source,
        refreshSource: (id) =>
          Effect.gen(function* () {
            expect(id).toBe(sourceId);
            yield* Ref.update(refreshes, (count) => count + 1);
            yield* Deferred.succeed(refreshed, undefined);
          }),
      }),
      Layer.mock(ServerBrowser)({
        openPrivateTab: (url, sessionId, profileId) =>
          Effect.gen(function* () {
            expect(url).toBe(start.url);
            expect(sessionId).toBe("owner");
            expect(profileId).toBe(usageLimitLoginProfile(sourceId, config));
            yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
            return { threadId: "private-browser:quota", tabId: "login", port: 0 };
          }),
      }),
    ]),
  );
  return { login, closed, refreshed, refreshes, recovered };
});

it.effect("refreshes the selected source until its account recovers, then closes the browser", () =>
  Effect.gen(function* () {
    const h = yield* setup;
    expect(yield* h.login.mutate(start, "owner")).toEqual({
      threadId: "private-browser:quota",
      tabId: "login",
    });
    yield* Deferred.await(h.refreshed);
    expect(yield* Deferred.isDone(h.closed)).toBe(false);
    yield* Ref.set(h.recovered, true);
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(h.closed);
  }).pipe(Effect.scoped),
);

it.effect("keeps a manual sign-in open for a healthy account until its owner finishes it", () =>
  Effect.gen(function* () {
    const h = yield* setup;
    yield* Ref.set(h.recovered, true);
    expect(yield* h.login.mutate({ ...start, manual: true }, "owner")).toEqual({
      threadId: "private-browser:quota",
      tabId: "login",
    });
    // A healthy account would satisfy the automatic check at once; a deliberate re-login must not.
    yield* TestClock.adjust("5 seconds");
    expect(yield* Ref.get(h.refreshes)).toBe(0);
    expect(yield* Deferred.isDone(h.closed)).toBe(false);

    expect(
      yield* h.login.mutate({ action: "finish", threadId: "private-browser:quota" }, "other"),
    ).toBeNull();
    expect(yield* Ref.get(h.refreshes)).toBe(0);
    expect(yield* Deferred.isDone(h.closed)).toBe(false);

    expect(
      yield* h.login.mutate({ action: "finish", threadId: "private-browser:quota" }, "owner"),
    ).toBeNull();
    expect(yield* Ref.get(h.refreshes)).toBe(1);
    yield* Deferred.await(h.closed);
  }).pipe(Effect.scoped),
);

it.effect(
  "rejects unconfigured login sites and keeps cancellation scoped to the initiating session",
  () =>
    Effect.gen(function* () {
      const h = yield* setup;
      expect(
        (yield* Effect.result(h.login.mutate({ ...start, url: "https://other.test/" }, "owner")))
          ._tag,
      ).toBe("Failure");
      yield* h.login.mutate(start, "owner");
      yield* h.login.mutate({ action: "cancel", threadId: "private-browser:quota" }, "other");
      expect(yield* Deferred.isDone(h.closed)).toBe(false);
      expect((yield* Effect.result(h.login.mutate(start, "other")))._tag).toBe("Failure");
      yield* h.login.mutate({ action: "cancel", threadId: "private-browser:quota" }, "owner");
      yield* Deferred.await(h.closed);
    }).pipe(Effect.scoped),
);

it.effect("expires abandoned logins without leaving a browser or refresh task", () =>
  Effect.gen(function* () {
    const h = yield* setup;
    yield* h.login.mutate(start, "owner");
    yield* Deferred.await(h.refreshed);
    yield* TestClock.adjust("10 minutes");
    yield* Deferred.await(h.closed);
  }).pipe(Effect.scoped),
);

it("only offers configured HTTP login URLs and isolates profiles when the source changes", () => {
  expect(
    usageLimitLoginUrls({
      ...config,
      cookieDomains: [
        "login.test",
        "https://login.test/",
        "file:///tmp/login",
        "https://user:pass@login.test/",
      ],
    }),
  ).toEqual(["https://login.test/"]);
  expect(usageLimitLoginProfile(sourceId, config)).not.toBe(
    usageLimitLoginProfile(sourceId, { ...config, url: "https://another.test/usage" }),
  );
});
