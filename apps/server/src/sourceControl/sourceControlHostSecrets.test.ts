import { assert, it } from "@effect/vitest";
import { DeviceHostId, SecretProviderId, UsageLimitSourceId } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";

import {
  SOURCE_CONTROL_HOST_SECRET_FIELDS,
  collectSourceControlHostSecretReferences,
  invalidateSettingsSecrets,
  resolveSourceControlHostSecrets,
} from "./sourceControlHostSecrets.ts";

const source = (reference: string) => ({
  provider: SecretProviderId.make("homelab"),
  reference,
});

const hosts = {
  github: { tokens: { "github.com": source("github#token"), "ghe.acme.test": "ghp_literal" } },
  bitbucket: { accessToken: source("bitbucket#retired") },
  gitcafe: { token: source("gitcafe#retired") },
  "tanstack-source": {
    tokens: { "source.tanstack.com": source("tanstack#token") },
    signIns: { "source.tanstack.com": "session" },
  },
};

function countingResolver() {
  const reads: Array<string> = [];
  const resolver = SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) =>
      Effect.sync(() =>
        references.map((reference) => {
          reads.push(reference.reference);
          if (reference.reference === "github#token") return "ghp_from_provider";
          if (reference.reference === "tanstack#token") return "src_from_provider";
          return undefined;
        }),
      ),
    invalidate: () => Effect.void,
  });
  return { reads, resolver };
}

it.effect(
  "replaces only the requested kind's credential references with the secrets they name",
  () =>
    Effect.gen(function* () {
      const { reads, resolver } = countingResolver();
      const resolved = yield* resolveSourceControlHostSecrets(resolver, hosts, "github");
      assert.deepEqual(resolved, {
        ...hosts,
        github: { tokens: { "github.com": "ghp_from_provider", "ghe.acme.test": "ghp_literal" } },
      });
      assert.deepEqual(reads, ["github#token"]);
    }),
);

it.effect("keeps a reference the provider cannot read, so it never passes for an unset one", () =>
  Effect.gen(function* () {
    const { reads, resolver } = countingResolver();
    const unavailable = { github: { tokens: { "github.com": source("missing#token") } } };
    const resolved = yield* resolveSourceControlHostSecrets(resolver, unavailable, "github");
    assert.deepEqual(resolved, unavailable);
    assert.deepEqual(reads, ["missing#token"]);
  }),
);

it.effect("never reads credential references for retired hosts or literal tokens", () =>
  Effect.gen(function* () {
    const { reads, resolver } = countingResolver();
    const literal = { ...hosts, github: { tokens: { "github.com": "literal" } } };
    for (const kind of ["bitbucket", "gitcafe", "github"]) {
      assert.strictEqual(yield* resolveSourceControlHostSecrets(resolver, literal, kind), literal);
    }
    assert.deepEqual(reads, []);
  }),
);

it("collects the references held in credential fields and skips literal values", () => {
  assert.deepEqual(collectSourceControlHostSecretReferences(hosts), [
    source("github#token"),
    source("tanstack#token"),
  ]);
  assert.deepEqual(
    collectSourceControlHostSecretReferences({
      bitbucket: { accessToken: "literal" },
      github: { tokens: { "github.com": "ghp_literal" } },
    }),
    [],
  );
});

it("keeps the credential fields of a removed host kind redactable", () => {
  assert.deepEqual(SOURCE_CONTROL_HOST_SECRET_FIELDS.get("tanstack-source"), ["tokens", "signIns"]);
});

it.effect("still resolves a removed host kind's credential references", () =>
  Effect.gen(function* () {
    const { reads, resolver } = countingResolver();
    const resolved = yield* resolveSourceControlHostSecrets(resolver, hosts, "tanstack-source");
    assert.deepEqual(resolved["tanstack-source"], {
      tokens: { "source.tanstack.com": "src_from_provider" },
      signIns: { "source.tanstack.com": "session" },
    });
    assert.deepEqual(reads, ["tanstack#token"]);
  }),
);

it.effect("reads a collected reference again once it is invalidated", () =>
  Effect.gen(function* () {
    let current = "stale";
    const cache = new Map<string, string>();
    const resolver = SecretResolver.SecretResolver.of({
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Effect.sync(() =>
          references.map((reference) => {
            const hit = cache.get(reference.reference);
            if (hit !== undefined) return hit;
            cache.set(reference.reference, current);
            return current;
          }),
        ),
      invalidate: (references) =>
        Effect.sync(() => {
          if (references === undefined) cache.clear();
          else for (const reference of references) cache.delete(reference.reference);
        }),
    });
    const read = () => resolveSourceControlHostSecrets(resolver, hosts, "github");
    const usageLimitSources = {
      [UsageLimitSourceId.make("referenced")]: {
        kind: "cliproxy",
        url: "https://hub.test",
        managementKey: source("cliproxy#key"),
        enabled: true,
      },
      [UsageLimitSourceId.make("literal")]: {
        kind: "cliproxy",
        url: "https://hub.test",
        managementKey: "plain-key",
        enabled: true,
      },
    } as const;
    const easDeviceHosts = [
      {
        kind: "eas" as const,
        id: DeviceHostId.make("ref"),
        label: "Ref",
        maxSessionMinutes: 30,
        idleMinutes: 10,
        maxConcurrentSessions: 2,
        accessToken: source("expo#token"),
      },
    ];
    const simlockDeviceHosts = [
      {
        kind: "simlock" as const,
        id: DeviceHostId.make("pool"),
        label: "Pool",
        gatewayUrl: "https://simlock.test:4700",
        agentToken: source("simlock#token"),
        maxLeases: 2,
        maxLeaseMinutes: 60,
      },
    ];
    cache.set("cliproxy#key", "stale");
    cache.set("voice#key", "stale");
    cache.set("expo#token", "stale");
    cache.set("simlock#token", "stale");
    assert.deepEqual((yield* read()).github, {
      tokens: { "github.com": "stale", "ghe.acme.test": "ghp_literal" },
    });
    current = "rotated";
    yield* invalidateSettingsSecrets(
      resolver,
      Effect.succeed({
        sourceControlHosts: hosts,
        cloudSpeechCredentials: { openai: source("voice#key"), xai: "", openrouter: "" },
        usageLimitSources,
        textGenerators: {},
        easDeviceHosts,
        simlockDeviceHosts,
      }),
    );
    assert.isFalse(cache.has("cliproxy#key"));
    assert.isFalse(cache.has("voice#key"));
    assert.isFalse(cache.has("expo#token"));
    assert.isFalse(cache.has("simlock#token"));
    assert.deepEqual((yield* read()).github, {
      tokens: { "github.com": "rotated", "ghe.acme.test": "ghp_literal" },
    });
    current = "rotated again";
    yield* invalidateSettingsSecrets(resolver, Effect.fail("settings unreadable"));
    assert.deepEqual((yield* read()).github, {
      tokens: { "github.com": "rotated again", "ghe.acme.test": "ghp_literal" },
    });
  }),
);
