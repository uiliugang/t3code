import {
  EffectiveSkill as EffectiveSkillSchema,
  EnvironmentId,
  IsoDateTime,
  ProviderDriverKind,
  SkillId,
  TagId,
  type SkillClock,
  type SkillDefinition,
  type SkillInstallation,
  type SkillNativeFeature,
  type SkillRelease,
  type TagEntity,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeEffectiveSkillProviderKind,
  resolveEffectiveSkillProviderCapabilities,
  resolveEffectiveSkills,
  resolveThreadEffectiveTagIds,
  type EffectiveSkillsContext,
  type LocalSkillPackage,
} from "./effectiveSkills.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const skillA = SkillId.make("550e8400-e29b-41d4-a716-446655440001");
const skillB = SkillId.make("550e8400-e29b-41d4-a716-446655440002");
const skillC = SkillId.make("550e8400-e29b-41d4-a716-446655440003");
const tagDcim = TagId.make("tag-dcim");
const tagWeb = TagId.make("tag-web");
const tagAlias = TagId.make("tag-dcim-alias");
const tagDeleted = TagId.make("tag-deleted");
const tagMissing = TagId.make("tag-missing");
const tagAliasToMissing = TagId.make("tag-alias-missing");
const tagCycleA = TagId.make("tag-cycle-a");
const tagCycleB = TagId.make("tag-cycle-b");

const decodeEffectiveSkill = Schema.decodeSync(EffectiveSkillSchema);
const nowIso = IsoDateTime.make("2026-12-25T00:00:00.000Z");

const clock = (physicalMs: number, environmentId: EnvironmentId = envA): SkillClock => ({
  physicalMs,
  logical: 0,
  environmentId,
});

const makeTag = (overrides: {
  readonly id: TagId;
  readonly name?: string;
  readonly deletedAt?: IsoDateTime | null;
  readonly mergedIntoTagId?: TagId | null;
}): TagEntity => ({
  id: overrides.id,
  name: overrides.name ?? overrides.id,
  normalizedName: (overrides.name ?? overrides.id).toLowerCase(),
  color: "blue",
  sortOrder: 0,
  pinnedAt: null,
  createdAt: nowIso,
  updatedAt: nowIso,
  updatedByEnvironmentId: envA,
  deletedAt: overrides.deletedAt ?? null,
  mergedIntoTagId: overrides.mergedIntoTagId ?? null,
});

const makeTagsById = (tags: ReadonlyArray<TagEntity>): ReadonlyMap<TagId, TagEntity> =>
  new Map(tags.map((tag) => [tag.id, tag]));

const makeDefinition = (overrides?: {
  readonly id?: SkillId;
  readonly name?: string;
  readonly description?: string;
  readonly digest?: string;
  readonly propagation?: SkillDefinition["propagation"]["value"];
  readonly environments?: SkillDefinition["scope"]["value"]["environments"];
  readonly tags?: SkillDefinition["scope"]["value"]["tags"];
  readonly deletedAt?: IsoDateTime | null;
}): SkillDefinition => ({
  id: overrides?.id ?? skillA,
  createdAt: nowIso,
  createdByEnvironmentId: envA,
  meta: {
    value: {
      name: overrides?.name ?? "code-review",
      description: overrides?.description ?? "Review pull requests",
      source: {
        kind: "skills",
        sourceId: "community",
        locator: "github.com/org/skills",
        requestedSkill: overrides?.name ?? "code-review",
      },
      policy: "automatic",
    },
    clock: clock(1_000),
  },
  desiredRelease: {
    value: {
      digest: overrides?.digest ?? "digest-v1",
      versionLabel: "1.0.0",
      changeKind: "upstream-auto",
      updatedByEnvironmentId: envA,
    },
    clock: clock(1_000),
  },
  propagation: {
    value: overrides?.propagation ?? { mode: "trusted-all" },
    clock: clock(1_000),
  },
  scope: {
    value: {
      environments: overrides?.environments ?? { mode: "all" },
      tags: overrides?.tags ?? { mode: "all" },
    },
    clock: clock(1_000),
  },
  deleted: {
    value: overrides?.deletedAt ?? null,
    clock: clock(1_000),
  },
});

const makeInstallation = (overrides?: {
  readonly skillId?: SkillId;
  readonly environmentId?: EnvironmentId;
  readonly installedDigest?: string | null;
  readonly status?: SkillInstallation["status"];
}): SkillInstallation => {
  const installedDigest =
    overrides?.installedDigest === undefined ? "digest-v1" : overrides.installedDigest;
  return {
    skillId: overrides?.skillId ?? skillA,
    environmentId: overrides?.environmentId ?? envA,
    installedDigest,
    actualDigest: installedDigest,
    availableUpstreamDigest: null,
    status: overrides?.status ?? (installedDigest === null ? "metadata-only" : "installed"),
    failureReason: null,
    failureDetail: null,
    localVersions: installedDigest === null ? [] : [installedDigest],
    cliExports: [],
    lastSyncedAt: nowIso,
  };
};

const makeLocalPackage = (overrides?: {
  readonly skillId?: SkillId;
  readonly digest?: string;
  readonly declaredName?: string;
  readonly description?: string;
  readonly packageDir?: string | null;
  readonly nativeFeaturesRequired?: ReadonlyArray<SkillNativeFeature>;
  readonly disableModelInvocation?: boolean;
  readonly userInvocable?: boolean;
}): LocalSkillPackage => {
  const skillId = overrides?.skillId ?? skillA;
  const digest = overrides?.digest ?? "digest-v1";
  const nativeFeaturesRequired = overrides?.nativeFeaturesRequired ?? [];
  const release: SkillRelease = {
    skillId,
    digest,
    createdAt: nowIso,
    label: "1.0.0",
    declaredName: overrides?.declaredName ?? "code-review",
    description: overrides?.description ?? "Review pull requests",
    capabilities: {
      hasScripts: false,
      hasReferences: false,
      hasHooks: nativeFeaturesRequired.includes("hooks"),
      disableModelInvocation: overrides?.disableModelInvocation ?? false,
      userInvocable: overrides?.userInvocable ?? true,
      nativeFeaturesRequired: [...nativeFeaturesRequired],
    },
    fileCount: 2,
    totalBytes: 512,
  };
  return {
    release,
    packageDir:
      overrides?.packageDir === undefined
        ? `/data/skills/versions/${skillId}/${digest}`
        : overrides.packageDir,
  };
};

const baseTags = makeTagsById([
  makeTag({ id: tagDcim, name: "DCIM" }),
  makeTag({ id: tagWeb, name: "Web" }),
  makeTag({ id: tagAlias, name: "DCIM Old", deletedAt: nowIso, mergedIntoTagId: tagDcim }),
  makeTag({ id: tagDeleted, name: "Deprecated", deletedAt: nowIso }),
  makeTag({
    id: tagAliasToMissing,
    name: "Dangling Alias",
    deletedAt: nowIso,
    mergedIntoTagId: tagMissing,
  }),
  makeTag({ id: tagCycleA, name: "Cycle A", deletedAt: nowIso, mergedIntoTagId: tagCycleB }),
  makeTag({ id: tagCycleB, name: "Cycle B", deletedAt: nowIso, mergedIntoTagId: tagCycleA }),
]);

const makeBaseContext = (overrides?: Partial<EffectiveSkillsContext>): EffectiveSkillsContext => ({
  currentEnvironmentId: envA,
  peerTrusted: true,
  bridgeOptedIn: false,
  provider: "codex",
  definitions: [makeDefinition()],
  installationsBySkillId: new Map([[skillA, makeInstallation()]]),
  localPackages: [makeLocalPackage()],
  tagsById: baseTags,
  ...overrides,
});

describe("resolveThreadEffectiveTagIds", () => {
  it("canonicalizes repo, scratch, and inherited tags and excludes unknown, deleted, dangling, and cyclic tags", () => {
    const resolved = resolveThreadEffectiveTagIds({
      repositoryTagIds: [tagAlias, tagMissing, tagDeleted],
      scratchTagIds: [tagWeb, tagAliasToMissing],
      inheritedParentTagIds: [tagCycleA, tagDcim],
      tagsById: baseTags,
    });

    expect([...resolved.activeTagIds].sort()).toEqual([tagDcim, tagWeb]);
    expect([...resolved.knownActiveTagIds].sort()).toEqual([tagDcim, tagWeb]);
  });

  it("never admits an unsynced tagId even though resolveCanonicalTagId returns it", () => {
    const resolved = resolveThreadEffectiveTagIds({
      repositoryTagIds: [tagMissing],
      scratchTagIds: [],
      tagsById: baseTags,
    });
    expect(resolved.activeTagIds.size).toBe(0);
  });
});

describe("provider normalization and capabilities", () => {
  it("maps ProviderDriverKind values and applies defaults per provider", () => {
    expect(normalizeEffectiveSkillProviderKind(ProviderDriverKind.make("codex"))).toBe("codex");
    expect(normalizeEffectiveSkillProviderKind(ProviderDriverKind.make("claudeAgent"))).toBe(
      "claudeAgent",
    );
    expect(normalizeEffectiveSkillProviderKind(ProviderDriverKind.make("pi"))).toBe("pi");
    expect(normalizeEffectiveSkillProviderKind(ProviderDriverKind.make("antigravity"))).toBe(
      "antigravity",
    );
    expect(normalizeEffectiveSkillProviderKind(ProviderDriverKind.make("opencode"))).toBe(
      "opencode",
    );
    expect(normalizeEffectiveSkillProviderKind(ProviderDriverKind.make("cursor"))).toBe("cursor");
    expect(normalizeEffectiveSkillProviderKind(ProviderDriverKind.make("acpRegistry"))).toBe("acp");

    const claude = resolveEffectiveSkillProviderCapabilities("claudeAgent");
    expect(claude.supportsNativeProjection).toBe(true);
    expect(claude.claudePluginName).toBe("t3");
    expect([...claude.supportedNativeFeatures].sort()).toEqual([
      "allowed-tools",
      "context-fork",
      "hooks",
    ]);

    const claudeFallback = resolveEffectiveSkillProviderCapabilities({
      kind: "claudeAgent",
      supportsNativeProjection: false,
    });
    expect(claudeFallback.supportsNativeProjection).toBe(false);
    expect(claudeFallback.supportedNativeFeatures.size).toBe(0);

    const piDefault = resolveEffectiveSkillProviderCapabilities("pi");
    expect(piDefault.supportsNativeProjection).toBe(false);

    const piNative = resolveEffectiveSkillProviderCapabilities({
      kind: "pi",
      supportsNativeProjection: true,
    });
    expect(piNative.supportsNativeProjection).toBe(true);

    const antigravityForced = resolveEffectiveSkillProviderCapabilities({
      kind: "antigravity",
      supportsNativeProjection: true,
    });
    expect(antigravityForced.supportsNativeProjection).toBe(false);
    expect(antigravityForced.supportedNativeFeatures.size).toBe(0);
  });
});

describe("resolveEffectiveSkills hard gates", () => {
  it("skips deleted tombstones completely", () => {
    const result = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ deletedAt: nowIso })],
      }),
    );
    expect(result.skills).toEqual([]);
    expect(result.enabledManaged).toEqual([]);
    expect(result.setFingerprint).toBe("");
    expect(result.contentFingerprint).toBe("");
  });

  it("enforces propagation policy and fails closed when trust flags are absent", () => {
    const trustedAllDef = makeDefinition({ propagation: { mode: "trusted-all" } });
    const untrusted = resolveEffectiveSkills(
      makeBaseContext({
        peerTrusted: false,
        bridgeOptedIn: false,
        definitions: [trustedAllDef],
        threadToolOverrides: {
          managedSkillIds: { [skillA]: true },
          skills: { "code-review": true },
        },
      }),
    );
    expect(untrusted.skills[0]).toMatchObject({
      eligible: false,
      enabled: false,
      disabledReason: "propagation-denied",
    });
    expect(untrusted.enabledManaged).toEqual([]);

    const bridgeOpted = resolveEffectiveSkills(
      makeBaseContext({
        peerTrusted: false,
        bridgeOptedIn: true,
        definitions: [trustedAllDef],
      }),
    );
    expect(bridgeOpted.enabledManaged).toHaveLength(1);

    const foreignLocalOnly = resolveEffectiveSkills(
      makeBaseContext({
        peerTrusted: true,
        bridgeOptedIn: true,
        definitions: [
          makeDefinition({ propagation: { mode: "local-only", originEnvironmentId: envB } }),
        ],
      }),
    );
    expect(foreignLocalOnly.skills[0]?.disabledReason).toBe("propagation-denied");

    const ownLocalOnly = resolveEffectiveSkills(
      makeBaseContext({
        peerTrusted: false,
        bridgeOptedIn: false,
        definitions: [
          makeDefinition({ propagation: { mode: "local-only", originEnvironmentId: envA } }),
        ],
      }),
    );
    expect(ownLocalOnly.enabledManaged).toHaveLength(1);

    const notInSelectedEnvs = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [
          makeDefinition({
            propagation: { mode: "selected-environments", environmentIds: [envB] },
          }),
        ],
      }),
    );
    expect(notInSelectedEnvs.skills[0]?.disabledReason).toBe("propagation-denied");
  });

  it("enforces environment and tag double-whitelist and blocks thread override bypass", () => {
    const envMismatch = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [
          makeDefinition({
            environments: { mode: "selected", ids: [envB] },
            tags: { mode: "all" },
          }),
        ],
        threadToolOverrides: { managedSkillIds: { [skillA]: true } },
      }),
    );
    expect(envMismatch.skills[0]).toMatchObject({
      eligible: false,
      enabled: false,
      disabledReason: "environment-out-of-scope",
    });

    const emptyEnvScope = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ environments: { mode: "selected", ids: [] } })],
      }),
    );
    expect(emptyEnvScope.skills[0]?.disabledReason).toBe("environment-out-of-scope");

    const tagMismatch = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [
          makeDefinition({
            environments: { mode: "selected", ids: [envA] },
            tags: { mode: "selected", ids: [tagDcim] },
          }),
        ],
        repositoryTagIds: [tagWeb],
        threadToolOverrides: {
          managedSkillIds: { [skillA]: true },
          skills: { "code-review": true },
        },
      }),
    );
    expect(tagMismatch.skills[0]).toMatchObject({
      eligible: false,
      enabled: false,
      disabledReason: "tag-out-of-scope",
    });

    const tagMatchedViaAlias = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [
          makeDefinition({
            environments: { mode: "selected", ids: [envA] },
            tags: { mode: "selected", ids: [tagAlias] },
          }),
        ],
        inheritedParentTagIds: [tagDcim],
      }),
    );
    expect(tagMatchedViaAlias.skills[0]).toMatchObject({
      eligible: true,
      enabled: true,
    });
    expect(tagMatchedViaAlias.enabledManaged).toHaveLength(1);
  });

  it("fails closed on empty tag selection, unsynced tags, and all-deleted tag whitelists", () => {
    const emptyTags = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ tags: { mode: "selected", ids: [] } })],
        repositoryTagIds: [tagDcim],
      }),
    );
    expect(emptyTags.skills[0]?.disabledReason).toBe("tag-out-of-scope");

    const pendingTag = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ tags: { mode: "selected", ids: [tagMissing] } })],
        repositoryTagIds: [tagMissing],
      }),
    );
    expect(pendingTag.skills[0]).toMatchObject({
      eligible: false,
      enabled: false,
      disabledReason: "pending-tags",
    });

    const pendingViaDanglingAlias = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ tags: { mode: "selected", ids: [tagAliasToMissing] } })],
        repositoryTagIds: [tagAliasToMissing],
      }),
    );
    expect(pendingViaDanglingAlias.skills[0]?.disabledReason).toBe("pending-tags");

    const pendingWithUnmatchedKnownTag = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ tags: { mode: "selected", ids: [tagMissing, tagWeb] } })],
        repositoryTagIds: [tagDcim],
      }),
    );
    expect(pendingWithUnmatchedKnownTag.skills[0]?.disabledReason).toBe("pending-tags");

    const pendingWithMatchedKnownTagOrRule = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ tags: { mode: "selected", ids: [tagMissing, tagDcim] } })],
        scratchTagIds: [tagDcim],
      }),
    );
    expect(pendingWithMatchedKnownTagOrRule.skills[0]).toMatchObject({
      eligible: true,
      enabled: true,
    });

    const allDeletedTags = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ tags: { mode: "selected", ids: [tagDeleted] } })],
        repositoryTagIds: [tagDcim],
      }),
    );
    expect(allDeletedTags.skills[0]?.disabledReason).toBe("tag-out-of-scope");
  });

  it("enforces local package readiness (installation, digest match, release, packageDir)", () => {
    expect(
      resolveEffectiveSkills(makeBaseContext({ installationsBySkillId: new Map() })).skills[0]
        ?.disabledReason,
    ).toBe("package-not-ready");

    expect(
      resolveEffectiveSkills(
        makeBaseContext({
          installationsBySkillId: new Map([[skillA, makeInstallation({ environmentId: envB })]]),
        }),
      ).skills[0]?.disabledReason,
    ).toBe("package-not-ready");

    expect(
      resolveEffectiveSkills(
        makeBaseContext({
          installationsBySkillId: new Map([[skillA, makeInstallation({ installedDigest: null })]]),
        }),
      ).skills[0]?.disabledReason,
    ).toBe("package-not-ready");

    expect(
      resolveEffectiveSkills(makeBaseContext({ localPackages: [] })).skills[0]?.disabledReason,
    ).toBe("package-not-ready");

    expect(
      resolveEffectiveSkills(
        makeBaseContext({
          localPackages: [makeLocalPackage({ digest: "digest-other" })],
        }),
      ).skills[0]?.disabledReason,
    ).toBe("package-not-ready");

    expect(
      resolveEffectiveSkills(
        makeBaseContext({
          localPackages: [makeLocalPackage({ packageDir: null })],
        }),
      ).skills[0]?.disabledReason,
    ).toBe("package-not-ready");

    expect(
      resolveEffectiveSkills(
        makeBaseContext({
          localPackages: [makeLocalPackage({ packageDir: "   " })],
        }),
      ).skills[0]?.disabledReason,
    ).toBe("package-not-ready");

    const installedOlderWhileDesiredNewer = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ digest: "digest-v2" })],
        installationsBySkillId: new Map([
          [skillA, makeInstallation({ installedDigest: "digest-v1", status: "downloading" })],
        ]),
        localPackages: [makeLocalPackage({ digest: "digest-v1" })],
      }),
    );
    expect(installedOlderWhileDesiredNewer.skills[0]).toMatchObject({
      eligible: true,
      enabled: true,
      digest: "digest-v1",
    });
  });

  it("enforces provider feature compatibility and preserves gate priority order", () => {
    const hooksPackage = makeLocalPackage({
      nativeFeaturesRequired: ["hooks", "context-fork"],
    });

    const onClaude = resolveEffectiveSkills(
      makeBaseContext({
        provider: "claudeAgent",
        localPackages: [hooksPackage],
      }),
    );
    expect(onClaude.skills[0]).toMatchObject({
      eligible: true,
      enabled: true,
      deliveryMode: "native-projection",
      invocationName: "t3:code-review",
      aliases: ["code-review"],
    });

    const onClaudeFallback = resolveEffectiveSkills(
      makeBaseContext({
        provider: { kind: "claudeAgent", supportsNativeProjection: false },
        localPackages: [hooksPackage],
      }),
    );
    expect(onClaudeFallback.skills[0]).toMatchObject({
      eligible: false,
      enabled: false,
      deliveryMode: "mcp-fallback",
      invocationName: "code-review",
      aliases: [],
      disabledReason: "provider-incompatible",
    });

    for (const provider of ["codex", "pi", "antigravity", "opencode", "cursor", "acp"] as const) {
      const result = resolveEffectiveSkills(
        makeBaseContext({
          provider,
          localPackages: [hooksPackage],
        }),
      );
      expect(result.skills[0]?.disabledReason).toBe("provider-incompatible");
    }

    const precedenceCheck = resolveEffectiveSkills(
      makeBaseContext({
        peerTrusted: false,
        definitions: [
          makeDefinition({
            propagation: { mode: "trusted-all" },
            environments: { mode: "selected", ids: [envB] },
            tags: { mode: "selected", ids: [tagMissing] },
          }),
        ],
        installationsBySkillId: new Map(),
        localPackages: [],
      }),
    );
    expect(precedenceCheck.skills[0]?.disabledReason).toBe("propagation-denied");
  });
});

describe("resolveEffectiveSkills shadowing, collision, and external skills", () => {
  it("shadows managed skills when a project skill shares the declared name (case-insensitive)", () => {
    const result = resolveEffectiveSkills(
      makeBaseContext({
        projectSkills: [
          {
            name: "Code-Review",
            description: "Project local review skill",
            packageDir: "/repo/.claude/skills/Code-Review",
          },
        ],
      }),
    );

    const managed = result.skills.find((s) => s.origin === "managed");
    const project = result.skills.find((s) => s.origin === "project");
    expect(managed).toMatchObject({
      skillId: skillA,
      eligible: false,
      enabled: false,
      disabledReason: "shadowed-by-project-skill",
    });
    expect(project).toMatchObject({
      origin: "project",
      declaredName: "Code-Review",
      invocationName: "Code-Review",
      deliveryMode: "provider-native",
      eligible: true,
      enabled: true,
    });
    expect(result.enabledManaged).toEqual([]);
  });

  it("resolves managed name collisions deterministically by lexicographically smallest skillId", () => {
    const defA = makeDefinition({ id: skillA, name: "Review" });
    const defB = makeDefinition({ id: skillB, name: "review" });
    const context = makeBaseContext({
      definitions: [defB, defA],
      installationsBySkillId: new Map([
        [skillA, makeInstallation({ skillId: skillA })],
        [skillB, makeInstallation({ skillId: skillB })],
      ]),
      localPackages: [
        makeLocalPackage({ skillId: skillA, declaredName: "Review" }),
        makeLocalPackage({ skillId: skillB, declaredName: "review" }),
      ],
    });

    const result = resolveEffectiveSkills(context);
    const entryA = result.skills.find((s) => s.skillId === skillA);
    const entryB = result.skills.find((s) => s.skillId === skillB);
    expect(entryA).toMatchObject({ eligible: true, enabled: true });
    expect(entryB).toMatchObject({
      eligible: false,
      enabled: false,
      disabledReason: "name-collision",
    });
    expect(result.enabledManaged.map((s) => s.skillId)).toEqual([skillA]);
  });

  it("does not let an ineligible managed skill cause a name collision with an eligible one", () => {
    const outOfScopeA = makeDefinition({
      id: skillA,
      name: "review",
      tags: { mode: "selected", ids: [tagDcim] },
    });
    const inScopeB = makeDefinition({ id: skillB, name: "review" });
    const result = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [outOfScopeA, inScopeB],
        installationsBySkillId: new Map([
          [skillA, makeInstallation({ skillId: skillA })],
          [skillB, makeInstallation({ skillId: skillB })],
        ]),
        localPackages: [
          makeLocalPackage({ skillId: skillA, declaredName: "review" }),
          makeLocalPackage({ skillId: skillB, declaredName: "review" }),
        ],
      }),
    );

    expect(result.skills.find((s) => s.skillId === skillA)?.disabledReason).toBe(
      "tag-out-of-scope",
    );
    expect(result.skills.find((s) => s.skillId === skillB)).toMatchObject({
      eligible: true,
      enabled: true,
    });
    expect(result.enabledManaged.map((s) => s.skillId)).toEqual([skillB]);
  });

  it("includes non-conflicting providerNativeSkills and drops duplicates of higher-priority skills", () => {
    const result = resolveEffectiveSkills(
      makeBaseContext({
        provider: "claudeAgent",
        definitions: [
          makeDefinition({ id: skillA, name: "code-review" }),
          makeDefinition({
            id: skillB,
            name: "deploy",
            tags: { mode: "selected", ids: [tagDcim] },
          }),
        ],
        installationsBySkillId: new Map([
          [skillA, makeInstallation({ skillId: skillA })],
          [skillB, makeInstallation({ skillId: skillB })],
        ]),
        localPackages: [
          makeLocalPackage({ skillId: skillA, declaredName: "code-review" }),
          makeLocalPackage({ skillId: skillB, declaredName: "deploy" }),
        ],
        projectSkills: [{ name: "repo:lint", description: "Repo linter" }],
        providerNativeSkills: [
          { name: "code-review", description: "Exported copy shadowed by managed" },
          { name: "t3:code-review", description: "Plugin scan duplicate" },
          { name: "repo:lint", description: "Shadowed by project skill" },
          { name: "deploy", description: "Allowed because managed deploy is tag-out-of-scope" },
          { name: "builtin/help", description: "Native helper" },
        ],
      }),
    );

    const nativeNames = result.skills
      .filter((s) => s.origin === "provider-native")
      .map((s) => s.declaredName);
    expect(nativeNames).toEqual(["builtin/help", "deploy"]);

    // Every emitted entry must strictly satisfy the wire EffectiveSkill schema.
    for (const skill of result.skills) {
      expect(() => decodeEffectiveSkill(skill)).not.toThrow();
    }
  });

  it("keeps collision loser ineligible when winner is soft-disabled and suppresses ghost native copies", () => {
    const result = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [
          makeDefinition({ id: skillA, name: "review" }),
          makeDefinition({ id: skillB, name: "review" }),
        ],
        installationsBySkillId: new Map([
          [skillA, makeInstallation({ skillId: skillA })],
          [skillB, makeInstallation({ skillId: skillB })],
        ]),
        localPackages: [
          makeLocalPackage({ skillId: skillA, declaredName: "review" }),
          makeLocalPackage({ skillId: skillB, declaredName: "review" }),
        ],
        threadToolOverrides: { managedSkillIds: { [skillA]: false } },
        providerNativeSkills: [{ name: "review", description: "CLI export duplicate" }],
      }),
    );

    expect(result.skills.find((s) => s.skillId === skillA)).toMatchObject({
      eligible: true,
      enabled: false,
      disabledReason: "disabled-by-thread",
    });
    expect(result.skills.find((s) => s.skillId === skillB)).toMatchObject({
      eligible: false,
      enabled: false,
      disabledReason: "name-collision",
    });
    expect(result.skills.filter((s) => s.origin === "provider-native")).toEqual([]);
    expect(result.enabledManaged).toEqual([]);
  });

  it("synthesizes schema-valid, collision-free external SkillIds for special, CJK, and long names", () => {
    const result = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [],
        installationsBySkillId: new Map(),
        localPackages: [],
        projectSkills: [
          { name: "foo:bar" },
          { name: "foo/bar" },
          { name: "中文技能" },
          { name: "a".repeat(160) },
          { name: "   " },
        ],
        environmentDisabledSkills: ["foo:bar"],
      }),
    );

    expect(result.skills).toHaveLength(4);
    const ids = new Set(result.skills.map((s) => s.skillId));
    expect(ids.size).toBe(4);
    for (const skill of result.skills) {
      expect(() => decodeEffectiveSkill(skill)).not.toThrow();
    }
    expect(result.skills.find((s) => s.declaredName === "foo:bar")).toMatchObject({
      eligible: true,
      enabled: false,
      disabledReason: "disabled-by-environment",
    });
  });
});

describe("resolveEffectiveSkills soft preferences, delivery modes, and fingerprints", () => {
  it("preserves disableModelInvocation and userInvocable and accepts pre-resolved activeTagIds", () => {
    const { activeTagIds } = resolveThreadEffectiveTagIds({
      repositoryTagIds: [tagAlias],
      scratchTagIds: [],
      tagsById: baseTags,
    });
    const result = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [makeDefinition({ tags: { mode: "selected", ids: [tagDcim] } })],
        localPackages: [
          makeLocalPackage({
            disableModelInvocation: true,
            userInvocable: false,
          }),
        ],
        activeTagIds,
      }),
    );

    expect(result.enabledManaged).toHaveLength(1);
    expect(result.enabledManaged[0]).toMatchObject({
      disableModelInvocation: true,
      userInvocable: false,
    });
  });

  it("overlays thread > project > environment managedSkillIds and legacy disabledSkills", () => {
    const envOff = resolveEffectiveSkills(
      makeBaseContext({
        environmentDisabledManagedSkillIds: [skillA],
      }),
    );
    expect(envOff.skills[0]).toMatchObject({
      eligible: true,
      enabled: false,
      disabledReason: "disabled-by-environment",
    });

    const projectReEnables = resolveEffectiveSkills(
      makeBaseContext({
        environmentDisabledManagedSkillIds: [skillA],
        projectDisabledManagedSkillIds: { [skillA]: false },
      }),
    );
    expect(projectReEnables.skills[0]).toMatchObject({
      eligible: true,
      enabled: true,
    });
    expect(projectReEnables.skills[0]?.disabledReason).toBeUndefined();

    const projectDisables = resolveEffectiveSkills(
      makeBaseContext({
        projectDisabledManagedSkillIds: { [skillA]: true },
      }),
    );
    expect(projectDisables.skills[0]).toMatchObject({
      eligible: true,
      enabled: false,
      disabledReason: "disabled-by-project",
    });

    const threadReEnables = resolveEffectiveSkills(
      makeBaseContext({
        projectDisabledManagedSkillIds: { [skillA]: true },
        threadToolOverrides: { managedSkillIds: { [skillA]: true } },
      }),
    );
    expect(threadReEnables.skills[0]).toMatchObject({
      eligible: true,
      enabled: true,
    });

    const threadDisables = resolveEffectiveSkills(
      makeBaseContext({
        environmentDisabledManagedSkillIds: [skillA],
        projectDisabledManagedSkillIds: { [skillA]: false },
        threadToolOverrides: { managedSkillIds: { [skillA]: false } },
      }),
    );
    expect(threadDisables.skills[0]).toMatchObject({
      eligible: true,
      enabled: false,
      disabledReason: "disabled-by-thread",
    });

    // Legacy name fallback works and exact skillId wins on the same layer.
    const legacyEnvOff = resolveEffectiveSkills(
      makeBaseContext({
        environmentDisabledSkills: ["CODE-REVIEW"],
      }),
    );
    expect(legacyEnvOff.skills[0]?.disabledReason).toBe("disabled-by-environment");

    const idWinsOverLegacyNameSameLayer = resolveEffectiveSkills(
      makeBaseContext({
        projectDisabledSkills: { "code-review": true },
        projectDisabledManagedSkillIds: { [skillA]: false },
      }),
    );
    expect(idWinsOverLegacyNameSameLayer.skills[0]).toMatchObject({
      eligible: true,
      enabled: true,
    });
  });

  it("maps deliveryMode, invocationName, and aliases per provider", () => {
    const codex = resolveEffectiveSkills(makeBaseContext({ provider: "codex" })).skills[0];
    expect(codex).toMatchObject({
      deliveryMode: "native-projection",
      invocationName: "code-review",
      aliases: [],
    });

    const claudeDefault = resolveEffectiveSkills(makeBaseContext({ provider: "claudeAgent" }))
      .skills[0];
    expect(claudeDefault).toMatchObject({
      deliveryMode: "native-projection",
      invocationName: "t3:code-review",
      aliases: ["code-review"],
    });

    const claudeCustomPlugin = resolveEffectiveSkills(
      makeBaseContext({
        provider: { kind: "claudeAgent", claudePluginName: "corp" },
      }),
    ).skills[0];
    expect(claudeCustomPlugin).toMatchObject({
      deliveryMode: "native-projection",
      invocationName: "corp:code-review",
      aliases: ["code-review"],
    });

    const piDefault = resolveEffectiveSkills(makeBaseContext({ provider: "pi" })).skills[0];
    expect(piDefault).toMatchObject({
      deliveryMode: "mcp-fallback",
      invocationName: "code-review",
      aliases: [],
    });

    const piNative = resolveEffectiveSkills(
      makeBaseContext({ provider: { kind: "pi", supportsNativeProjection: true } }),
    ).skills[0];
    expect(piNative).toMatchObject({
      deliveryMode: "native-projection",
      invocationName: "code-review",
      aliases: [],
    });

    for (const provider of [
      "antigravity",
      "opencode",
      "cursor",
      "acp",
      ProviderDriverKind.make("acpRegistry"),
    ] as const) {
      const entry = resolveEffectiveSkills(makeBaseContext({ provider })).skills[0];
      expect(entry).toMatchObject({
        deliveryMode: "mcp-fallback",
        invocationName: "code-review",
        aliases: [],
      });
    }
  });

  it("computes deterministic setFingerprint and contentFingerprint sensitive to set vs digest changes", () => {
    const makePairContext = (order: "ab" | "ba", digestA: string) =>
      makeBaseContext({
        definitions:
          order === "ab"
            ? [
                makeDefinition({ id: skillA, name: "alpha", digest: digestA }),
                makeDefinition({ id: skillB, name: "beta", digest: "digest-b1" }),
              ]
            : [
                makeDefinition({ id: skillB, name: "beta", digest: "digest-b1" }),
                makeDefinition({ id: skillA, name: "alpha", digest: digestA }),
              ],
        installationsBySkillId: new Map([
          [skillA, makeInstallation({ skillId: skillA, installedDigest: digestA })],
          [skillB, makeInstallation({ skillId: skillB, installedDigest: "digest-b1" })],
        ]),
        localPackages: [
          makeLocalPackage({ skillId: skillA, digest: digestA, declaredName: "alpha" }),
          makeLocalPackage({ skillId: skillB, digest: "digest-b1", declaredName: "beta" }),
        ],
      });

    const v1Ab = resolveEffectiveSkills(makePairContext("ab", "digest-a1"));
    const v1Ba = resolveEffectiveSkills(makePairContext("ba", "digest-a1"));
    expect(v1Ab.enabledManaged.map((s) => s.skillId)).toEqual([skillA, skillB]);
    expect(v1Ba.enabledManaged.map((s) => s.skillId)).toEqual([skillA, skillB]);
    expect(v1Ab.setFingerprint).toBe(v1Ba.setFingerprint);
    expect(v1Ab.contentFingerprint).toBe(v1Ba.contentFingerprint);
    expect(v1Ab.setFingerprint.length).toBeGreaterThan(0);

    // Digest-only upgrade keeps setFingerprint stable while updating contentFingerprint.
    const v2 = resolveEffectiveSkills(makePairContext("ab", "digest-a2"));
    expect(v2.setFingerprint).toBe(v1Ab.setFingerprint);
    expect(v2.contentFingerprint).not.toBe(v1Ab.contentFingerprint);

    // Adding a third enabled skill changes both fingerprints.
    const withThree = resolveEffectiveSkills(
      makeBaseContext({
        definitions: [
          makeDefinition({ id: skillA, name: "alpha", digest: "digest-a1" }),
          makeDefinition({ id: skillB, name: "beta", digest: "digest-b1" }),
          makeDefinition({ id: skillC, name: "gamma", digest: "digest-c1" }),
        ],
        installationsBySkillId: new Map([
          [skillA, makeInstallation({ skillId: skillA, installedDigest: "digest-a1" })],
          [skillB, makeInstallation({ skillId: skillB, installedDigest: "digest-b1" })],
          [skillC, makeInstallation({ skillId: skillC, installedDigest: "digest-c1" })],
        ]),
        localPackages: [
          makeLocalPackage({ skillId: skillA, digest: "digest-a1", declaredName: "alpha" }),
          makeLocalPackage({ skillId: skillB, digest: "digest-b1", declaredName: "beta" }),
          makeLocalPackage({ skillId: skillC, digest: "digest-c1", declaredName: "gamma" }),
        ],
      }),
    );
    expect(withThree.setFingerprint).not.toBe(v1Ab.setFingerprint);
    expect(withThree.contentFingerprint).not.toBe(v1Ab.contentFingerprint);

    // Changing deliveryMode or invocationName changes both fingerprints.
    const onMcpFallback = resolveEffectiveSkills({
      ...makePairContext("ab", "digest-a1"),
      provider: "antigravity",
    });
    expect(onMcpFallback.setFingerprint).not.toBe(v1Ab.setFingerprint);
    expect(onMcpFallback.contentFingerprint).not.toBe(v1Ab.contentFingerprint);

    const onClaudePluginA = resolveEffectiveSkills({
      ...makePairContext("ab", "digest-a1"),
      provider: { kind: "claudeAgent", claudePluginName: "t3" },
    });
    const onClaudePluginB = resolveEffectiveSkills({
      ...makePairContext("ab", "digest-a1"),
      provider: { kind: "claudeAgent", claudePluginName: "custom" },
    });
    expect(onClaudePluginA.setFingerprint).not.toBe(onClaudePluginB.setFingerprint);
    expect(onClaudePluginA.contentFingerprint).not.toBe(onClaudePluginB.contentFingerprint);
  });
});
