import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import { BrowserCookieReader } from "../preview/BrowserCookieReader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("local-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("opaque-hub")]: {
            kind: "cliproxy",
            url: "file:///tmp/hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("named-hub")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            label: "Named hub",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("valid-hub")]: {
            kind: "cliproxy",
            url: "https://hub.test:8317/team-a/management.html",
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make(" ")]: {
            kind: "cliproxy",
            url: "localhost:8317",
            managementKey: "",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
      NodeCrypto.layer,
    ]),
  ),
);

it.effect("publishes validated HTTP quotas as display-only accounts", () => {
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const accounts = [
    { id: "account", label: "External plan", providerInstanceId: "work-codex", windows: [window] },
    { id: "unbound", label: "Unbound plan", windows: [window] },
    { id: "override", label: "Override plan", providerInstanceId: "old-codex", windows: [window] },
    { id: "disabled", label: "Unlinked plan", providerInstanceId: "old-codex", windows: [window] },
    { id: "constructor", label: "Unbound special ID", windows: [window] },
  ];
  let usedPercent = 35;
  let oversized = false;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(url.href).toBe("https://quota.test/v1");
      expect(request.headers.authorization).toBe("Bearer test-token");
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    version: 1,
                    accounts: accounts.map((account) => ({
                      ...account,
                      windows: [{ ...window, usedPercent }],
                    })),
                  }),
                ),
              );
              if (oversized) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
              controller.close();
            },
          }),
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const [snapshot] = yield* sources.current;
    expect(snapshot).toMatchObject({
      kind: "http",
      accounts: [],
      quotaAccounts: [
        accounts[0],
        { ...accounts[1], providerInstanceId: "personal-codex" },
        { ...accounts[2], providerInstanceId: "work-codex" },
        { id: "disabled", label: "Unlinked plan", windows: [window] },
        accounts[4],
      ],
    });
    expect(snapshot?.quotaAccounts?.[3]?.providerInstanceId).toBeUndefined();
    expect(snapshot?.origin).toBeUndefined();
    const settings = yield* ServerSettings.ServerSettingsService;
    const current = yield* settings.getSettings;
    yield* settings.updateSettings({
      usageLimitSources: {
        [UsageLimitSourceId.make("quota")]: {
          ...current.usageLimitSources[UsageLimitSourceId.make("quota")]!,
          accountBindings: {},
        },
      },
    });
    yield* sources.refresh;
    expect((yield* sources.current)[0]?.quotaAccounts).toEqual(accounts);
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    // The source config did not change, so the failed read keeps showing the last good quotas.
    expect(failed?.quotaAccounts).toEqual(accounts);
    usedPercent = 35;
    oversized = true;
    yield* sources.refresh;
    expect((yield* sources.current)[0]).toMatchObject({
      accounts: [],
      error: "Could not read the HTTP quota source.",
    });
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("quota")]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            accountBindings: {
              unbound: ProviderInstanceId.make("personal-codex"),
              override: ProviderInstanceId.make("work-codex"),
              disabled: null,
            },
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("binds an unbound HTTP quota account to the one provider instance named like it", () => {
  const window = { id: "daily", kind: "other", label: "Daily", usedPercent: 12 };
  const accounts = [
    // Source labels often differ from provider names in case or spacing only.
    { id: "catpaw", label: " claude  · catpaw ", windows: [window] },
    { id: "api", label: "Claude · API", windows: [window] },
    { id: "twins", label: "Claude · Twins", windows: [window] },
    { id: "external", label: "External plan", windows: [window] },
    // A provider keeps its driver's default name until the user names it.
    { id: "default", label: "Claude", windows: [window] },
  ];
  const client = HttpClient.make((request) =>
    Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json({ version: 1, accounts }))),
  );
  const catpaw = ProviderInstanceId.make("catpaw");
  const api = ProviderInstanceId.make("api");
  const twinA = ProviderInstanceId.make("twin-a");
  const sourceId = UsageLimitSourceId.make("quota");
  const named = (displayName: string) => ({
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName,
  });
  const unbound = [undefined, undefined, undefined, undefined, undefined];
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const bindings = () =>
      Effect.gen(function* () {
        yield* sources.refresh;
        const [snapshot] = yield* sources.current;
        return snapshot?.quotaAccounts?.map((account) => account.providerInstanceId);
      });
    expect(yield* bindings()).toEqual([catpaw, api, undefined, undefined, undefined]);
    // Naming one twin differently leaves the other as the only provider under that name.
    const settings = yield* ServerSettings.ServerSettingsService;
    const rename = (instanceId: ProviderInstanceId, displayName: string) =>
      Effect.gen(function* () {
        const current = yield* settings.getSettings;
        yield* settings.updateSettings({
          providerInstances: {
            ...current.providerInstances,
            [instanceId]: named(displayName),
          },
        });
      });
    yield* rename(ProviderInstanceId.make("twin-b"), "Claude · Other");
    expect(yield* bindings()).toEqual([catpaw, api, twinA, undefined, undefined]);
    // An explicit "None" binding keeps a same-named provider apart.
    yield* settings.updateSettings({
      usageLimitSources: {
        [sourceId]: {
          kind: "http",
          url: "https://quota.test/v1",
          managementKey: "test-token",
          accountBindings: { catpaw: null },
          enabled: true,
        },
      },
    });
    expect(yield* bindings()).toEqual([undefined, api, twinA, undefined, undefined]);
    // A renamed provider no longer carries the account named as it was.
    yield* rename(catpaw, "Renamed");
    yield* rename(api, "Renamed");
    yield* rename(twinA, "Renamed");
    expect(yield* bindings()).toEqual(unbound);
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        providerInstances: {
          [catpaw]: named("Claude · Catpaw"),
          [api]: named("Claude · API"),
          [ProviderInstanceId.make("twin-a")]: named("Claude · Twins"),
          [ProviderInstanceId.make("twin-b")]: named("Claude · Twins"),
          [ProviderInstanceId.make("plain")]: { driver: ProviderDriverKind.make("claudeAgent") },
        },
        usageLimitSources: {
          [sourceId]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect(
  "keeps HTTP quota accounts through a failed read only while the source config is unchanged",
  () => {
    let failing = false;
    let usedPercent = 12;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (failing) {
          return HttpClientResponse.fromWeb(request, new Response("boom", { status: 500 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            version: 1,
            accounts: [
              {
                id: "account",
                label: "External plan",
                status: "needs_auth",
                error: { code: "auth_required" },
                windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent }],
              },
            ],
          }),
        );
      }),
    );
    const sourceId = UsageLimitSourceId.make("quota");
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const [ready] = yield* sources.current;
      expect(ready?.quotaAccounts?.[0]?.status).toBe("needs_auth");

      failing = true;
      yield* sources.refreshSource(sourceId);
      const [failedSingle] = yield* sources.current;
      expect(failedSingle).toMatchObject({
        error: "Could not read the HTTP quota source.",
      });
      expect(failedSingle?.quotaAccounts).toEqual(ready?.quotaAccounts);

      yield* sources.refresh;
      const [failedFull] = yield* sources.current;
      expect(failedFull).toMatchObject({
        error: "Could not read the HTTP quota source.",
      });
      expect(failedFull?.quotaAccounts).toEqual(ready?.quotaAccounts);

      usedPercent = 42;
      failing = false;
      yield* sources.refresh;
      const [recovered] = yield* sources.current;
      expect(recovered?.error).toBeUndefined();
      expect(recovered?.quotaAccounts?.[0]?.windows[0]?.usedPercent).toBe(42);

      const settings = yield* ServerSettings.ServerSettingsService;
      const current = yield* settings.getSettings;
      failing = true;
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId]: { ...current.usageLimitSources[sourceId]!, label: "Renamed quota" },
        },
      });
      yield* sources.refresh;
      const [renamed] = yield* sources.current;
      expect(renamed?.label).toBe("Renamed quota");
      expect(renamed?.quotaAccounts).toBeUndefined();

      yield* settings.updateSettings({ usageLimitSources: { [sourceId]: null } });
      yield* sources.refresh;
      expect(yield* sources.current).toEqual([]);
      yield* settings.updateSettings({
        usageLimitSources: {
          [sourceId]: {
            kind: "http",
            url: "https://quota.test/v1",
            managementKey: "test-token",
            enabled: true,
          },
        },
      });
      yield* sources.refresh;
      const [readded] = yield* sources.current;
      expect(readded?.quotaAccounts).toBeUndefined();
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        ServerSettings.layerTest({
          usageLimitSources: {
            [sourceId]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string | undefined> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length > 0),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["Bearer resolved-key"]);
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("resolved-hub")]: {
            kind: "cliproxy",
            url: "https://resolved.test",
            managementKey: keySource("cliproxy#key"),
            enabled: true,
          },
          [UsageLimitSourceId.make("unresolved-hub")]: {
            kind: "cliproxy",
            url: "https://unresolved.test",
            managementKey: keySource("missing#key"),
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) =>
          Effect.succeed(
            references.map((reference) =>
              reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
            ),
          ),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("keeps an account's last good reading when the hub's next read of it is refused", () => {
  let refused = true;
  let workspace = "account-a";
  let listsIdentity = true;
  const readAccount = Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    return Effect.gen(function* () {
      yield* sources.refresh;
      const [source] = yield* sources.current;
      return source?.accounts[0]?.usageLimits;
    });
  });
  return Effect.gen(function* () {
    const read = yield* readAccount;
    // Nothing to keep yet: the account stays listed as unreadable.
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    refused = false;
    const good = yield* read;
    expect(good?.windows.map((window) => window.usedPercent)).toEqual([78]);
    expect(good?.unavailable).toBeUndefined();
    refused = true;
    expect(yield* read).toEqual(good);
    // The same auth file now holds another login, whose reading is unknown.
    workspace = "account-b";
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
    // A file that lists no login cannot show whether the next one is the same.
    listsIdentity = false;
    refused = false;
    yield* read;
    refused = true;
    expect(yield* read).toMatchObject({ windows: [], unavailable: { reason: "probeFailed" } });
  }).pipe(
    Effect.provide([
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("hub")]: {
            kind: "cliproxy",
            url: "http://hub.test:8317",
            managementKey: "management-secret",
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (new URL(request.url).pathname.endsWith("/auth-files")) {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  files: [
                    {
                      id: "first.json",
                      auth_index: "a",
                      provider: "codex",
                      ...(listsIdentity
                        ? {
                            email: "first@example.com",
                            id_token: { chatgpt_account_id: workspace },
                          }
                        : {}),
                    },
                  ],
                }),
              );
            }
            const usage = {
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: 78,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            };
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                refused
                  ? { status_code: 429, body: "{}" }
                  : { status_code: 200, body: JSON.stringify(usage) },
              ),
            );
          }),
        ),
      ),
      NodeCrypto.layer,
    ]),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset or already reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks only its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  {
    name: "no account of the driver",
    accounts: [{ driver: "codex", windows: [spent("five_hour", 1)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
  {
    name: "an account that lists no models is left out of an alias",
    accounts: [{ windows: [spent("five_hour", 1)] }, { models: [], windows: [] }],
    model: "opus",
    expected: at(1),
  },
  {
    name: "a hub thinking suffix routes by its base model",
    accounts: [
      { driver: "codex", models: ["gpt-5.2"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.2(high)",
    expected: at(3),
  },
  {
    name: "an own-driver account whose model list was unread still counts",
    accounts: [
      { windows: [spent("five_hour", 1)] },
      {
        driver: "antigravity",
        models: ["claude-sonnet-4-6"],
        windows: [spent("3p-5h", 8)],
      },
    ],
    model: "claude-sonnet-4-6",
    expected: at(1),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", null),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.sync(() => current),
              refresh: Effect.suspend(() => refresh),
            }),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect(
  "prefers renewed quota cookies and falls back to the default browser for other domains",
  () => {
    const seenHeaders: Array<string | undefined> = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        seenHeaders.push(request.headers["x-usage-browser-cookies"]);
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              version: 1,
              accounts: [
                {
                  id: "catpaw-personal",
                  label: "Claude · Catpaw",
                  windows: [
                    {
                      id: "catpaw_daily",
                      kind: "other",
                      label: "Daily",
                      labels: { en: "Daily", "zh-CN": "日额度" },
                      usedPercent: 40,
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );
    return Effect.gen(function* () {
      const sources = yield* UsageLimitSources.make;
      yield* sources.refresh;
      const snapshots = yield* sources.current;
      expect(snapshots[0]?.quotaAccounts?.[0]?.id).toBe("catpaw-personal");
      expect(JSON.parse(seenHeaders[0] ?? "{}")).toEqual({
        "console.catpaw.sankuai.com": "518aba86d4_ssoid=catpaw-val",
        "friday.sankuai.com": "12d702aa62_ssoid=friday-val",
      });
    }).pipe(
      Effect.provide([
        Layer.succeed(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(BrowserCookieReader, {
          readCookies: (urls, profileId, runtime) =>
            Effect.sync(() => {
              if (profileId) {
                expect(runtime).toBe("server");
                expect(profileId).toMatch(/^quota-/);
                return { "https://friday.sankuai.com/": "12d702aa62_ssoid=friday-val" };
              }
              expect(urls).toEqual(["https://console.catpaw.sankuai.com/"]);
              return {
                "https://console.catpaw.sankuai.com/": "518aba86d4_ssoid=catpaw-val",
              };
            }),
          registerFallback: () => Effect.void,
        }),
        ServerSettings.layerTest({
          usageLimitSources: {
            [UsageLimitSourceId.make("http-proxy")]: {
              kind: "http",
              url: "http://uiliugang.ide:8082/v1/usage",
              managementKey: "usage-token",
              cookieDomains: ["console.catpaw.sankuai.com", "https://friday.sankuai.com/aiCredit/"],
              enabled: true,
            },
          },
        }),
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        Layer.succeed(HttpClient.HttpClient, client),
        NodeCrypto.layer,
      ]),
    );
  },
);

it.effect("reads OpenAI organization costs directly with pagination and monthly budget", () => {
  let requests = 0;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests += 1;
      expect(request.headers.authorization).toBe("Bearer sk-admin-test");
      expect(url.pathname).toBe("/v1/organization/costs");
      expect(url.searchParams.get("bucket_width")).toBe("1d");
      if (url.searchParams.get("page") === "page-2") {
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              data: [{ results: [{ amount: { value: "25.50", currency: "usd" } }] }],
              has_more: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            data: [{ results: [{ amount: { value: 14.5, currency: "usd" } }] }],
            has_more: true,
            next_page: "page-2",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 1, 10, 0, 0));
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(requests).toBe(2);
    expect(snapshots[0]?.error).toBeUndefined();
    expect(snapshots[0]?.quotaAccounts).toEqual([
      {
        id: "codex-api",
        label: "Codex API",
        windows: [
          {
            id: "codex_monthly",
            kind: "monthly",
            label: "Monthly",
            labels: { en: "Monthly", "zh-CN": "月额度" },
            usedPercent: 20,
            resetsAt: "2027-01-01T00:00:00.000Z",
          },
        ],
      },
    ]);
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("http-codex")]: {
            kind: "http",
            format: "openaiCosts",
            label: "Codex API",
            url: "https://api.openai.com/v1/organization/costs",
            managementKey: "sk-admin-test",
            monthlyBudgetUsd: 200,
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});

it.effect("reports Admin API key requirement when OpenAI costs returns 403", () => {
  const client = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("forbidden", { status: 403 }))),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots[0]?.error).toContain("Admin API key");
  }).pipe(
    Effect.provide([
      Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
      }),
      ServerSettings.layerTest({
        usageLimitSources: {
          [UsageLimitSourceId.make("http-codex-forbidden")]: {
            kind: "http",
            format: "openaiCosts",
            url: "https://api.openai.com/v1/organization/costs",
            managementKey: "sk-proj-not-admin",
            monthlyBudgetUsd: 200,
            enabled: true,
          },
        },
      }),
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(false),
      }),
      Layer.succeed(HttpClient.HttpClient, client),
      NodeCrypto.layer,
    ]),
  );
});
