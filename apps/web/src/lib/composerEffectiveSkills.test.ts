import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SkillId,
  TagId,
  type ServerProvider,
  type SkillDefinition,
  type SkillInstallation,
  type SkillRelease,
  type SkillSyncedState,
  type TagEntity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isComposerManagedSkill, resolveComposerEffectiveSkills } from "./composerEffectiveSkills";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const PROJECT_ID = ProjectId.make("proj-1");
const TAG_DCIM = TagId.make("tag-dcim");
const TAG_OTHER = TagId.make("tag-other");
const NOW = IsoDateTime.make("2026-12-20T00:00:00.000Z");

function makeClock(physicalMs: number, environmentId = ENV_A) {
  return { physicalMs, logical: 0, environmentId };
}

function makeTag(id: TagId, name: string): TagEntity {
  return {
    id,
    name,
    normalizedName: name.toLowerCase(),
    color: "blue",
    sortOrder: 0,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_A,
    deletedAt: null,
    mergedIntoTagId: null,
  };
}

function makeProvider(
  driver: ServerProvider["driver"],
  skills: ServerProvider["skills"],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(`${driver}-1`),
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW,
    models: [],
    slashCommands: [],
    skills,
  };
}

function makeManagedDefinition(input: {
  readonly id: SkillId;
  readonly name: string;
  readonly digest: string;
  readonly environments?: SkillDefinition["scope"]["value"]["environments"];
  readonly tags?: SkillDefinition["scope"]["value"]["tags"];
  readonly propagation?: SkillDefinition["propagation"]["value"];
}): SkillDefinition {
  const clock = makeClock(1_000);
  return {
    id: input.id,
    createdAt: NOW,
    createdByEnvironmentId: ENV_A,
    meta: {
      clock,
      value: {
        name: input.name,
        description: `${input.name} description`,
        source: {
          kind: "skills",
          sourceId: "community",
          locator: "org/repo",
          requestedSkill: input.name,
        },
        policy: "automatic",
      },
    },
    desiredRelease: {
      clock,
      value: {
        digest: input.digest,
        changeKind: "manual",
        updatedByEnvironmentId: ENV_A,
      },
    },
    propagation: {
      clock,
      value: input.propagation ?? { mode: "trusted-all" },
    },
    scope: {
      clock,
      value: {
        environments: input.environments ?? { mode: "all" },
        tags: input.tags ?? { mode: "all" },
      },
    },
    deleted: { clock, value: null },
  };
}

function makeInstallation(
  skillId: SkillId,
  digest: string | null,
  overrides?: Partial<SkillInstallation>,
): SkillInstallation {
  return {
    skillId,
    environmentId: ENV_A,
    installedDigest: digest,
    actualDigest: digest,
    availableUpstreamDigest: null,
    status: digest === null ? "waiting-transfer" : "installed",
    failureReason: null,
    failureDetail: null,
    localVersions: digest === null ? [] : [digest],
    cliExports: [],
    lastSyncedAt: NOW,
    ...overrides,
  };
}

function makeRelease(
  skillId: SkillId,
  declaredName: string,
  digest: string,
  overrides?: Partial<SkillRelease["capabilities"]>,
): SkillRelease {
  return {
    skillId,
    digest,
    createdAt: NOW,
    declaredName,
    description: `${declaredName} release`,
    capabilities: {
      hasScripts: false,
      hasReferences: false,
      hasHooks: false,
      disableModelInvocation: false,
      userInvocable: true,
      nativeFeaturesRequired: [],
      ...overrides,
    },
    fileCount: 1,
    totalBytes: 128,
  };
}

describe("resolveComposerEffectiveSkills", () => {
  const dcimTag = makeTag(TAG_DCIM, "dcim");
  const otherTag = makeTag(TAG_OTHER, "other");
  const tagRegistry = {
    tagsById: new Map<TagId, TagEntity>([
      [TAG_DCIM, dcimTag],
      [TAG_OTHER, otherTag],
    ]),
    tagIdsByRepositoryKey: new Map<string, ReadonlyArray<TagId>>([["repo:dcim", [TAG_DCIM]]]),
  };

  it("falls back smoothly to resolveProviderSkillsForCwd on legacy servers or before synced state arrives", () => {
    const provider = makeProvider(ProviderDriverKind.make("codex"), [
      {
        name: "legacy-skill",
        path: "/home/user/.agents/skills/legacy-skill/SKILL.md",
        scope: "user",
        enabled: true,
      },
    ]);

    const legacyResult = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: false,
      skillSyncedState: null,
      providerStatus: provider,
      cwd: "/workspace/app",
      tagRegistry,
      repositoryKeys: ["repo:dcim"],
      scratchTagIds: [],
      serverSettings: null,
      projectId: PROJECT_ID,
      threadToolOverrides: null,
    });
    expect(legacyResult.map((s) => s.name)).toEqual(["legacy-skill"]);
    expect(isComposerManagedSkill(legacyResult[0]!)).toBe(false);

    const loadingResult = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: null,
      providerStatus: provider,
      cwd: "/workspace/app",
      tagRegistry,
      repositoryKeys: ["repo:dcim"],
      scratchTagIds: [],
      serverSettings: null,
      projectId: PROJECT_ID,
      threadToolOverrides: null,
    });
    expect(loadingResult.map((s) => s.name)).toEqual(["legacy-skill"]);
  });

  it("enforces tag/environment hard gates, userInvocable, disableModelInvocation, and attaches managed metadata", () => {
    const dcimSkillId = SkillId.make("sk-dcim");
    const otherTagSkillId = SkillId.make("sk-other-tag");
    const otherEnvSkillId = SkillId.make("sk-other-env");
    const manualOnlySkillId = SkillId.make("sk-manual");
    const agentOnlySkillId = SkillId.make("sk-agent-only");

    const syncedState: SkillSyncedState = {
      environmentId: ENV_A,
      definitions: [
        makeManagedDefinition({
          id: dcimSkillId,
          name: "dcim-triage",
          digest: "dig-dcim-1",
          tags: { mode: "selected", ids: [TAG_DCIM] },
        }),
        makeManagedDefinition({
          id: otherTagSkillId,
          name: "other-tag-only",
          digest: "dig-other-1",
          tags: { mode: "selected", ids: [TAG_OTHER] },
        }),
        makeManagedDefinition({
          id: otherEnvSkillId,
          name: "other-env-only",
          digest: "dig-env-1",
          environments: { mode: "selected", ids: [ENV_B] },
        }),
        makeManagedDefinition({
          id: manualOnlySkillId,
          name: "deploy-prod",
          digest: "dig-manual-1",
        }),
        makeManagedDefinition({
          id: agentOnlySkillId,
          name: "internal-helper",
          digest: "dig-agent-1",
        }),
      ],
      installations: [
        makeInstallation(dcimSkillId, "dig-dcim-1"),
        makeInstallation(otherTagSkillId, "dig-other-1"),
        makeInstallation(otherEnvSkillId, "dig-env-1"),
        makeInstallation(manualOnlySkillId, "dig-manual-1"),
        makeInstallation(agentOnlySkillId, "dig-agent-1"),
      ],
      releases: [
        makeRelease(dcimSkillId, "dcim-triage", "dig-dcim-1"),
        makeRelease(otherTagSkillId, "other-tag-only", "dig-other-1"),
        makeRelease(otherEnvSkillId, "other-env-only", "dig-env-1"),
        makeRelease(manualOnlySkillId, "deploy-prod", "dig-manual-1", {
          disableModelInvocation: true,
          userInvocable: true,
        }),
        makeRelease(agentOnlySkillId, "internal-helper", "dig-agent-1", {
          userInvocable: false,
        }),
      ],
    };

    const provider = makeProvider(ProviderDriverKind.make("antigravity"), [
      {
        name: "project-check",
        path: "/workspace/app/.agents/skills/project-check/SKILL.md",
        scope: "project",
        enabled: true,
      },
    ]);

    const skills = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: provider,
      cwd: "/workspace/app",
      tagRegistry,
      repositoryKeys: ["repo:dcim"],
      scratchTagIds: [],
      serverSettings: {
        disabledManagedSkillIds: [],
        disabledSkills: [],
        projectSettingsOverrides: {},
        skillSyncBridgeOptIn: false,
      },
      projectId: PROJECT_ID,
      threadToolOverrides: {
        // Attempting to enable an out-of-scope tag skill at thread level cannot bypass the hard gate.
        managedSkillIds: { [otherTagSkillId]: true },
      },
    });

    const byName = new Map(skills.map((skill) => [skill.name, skill] as const));

    expect(byName.get("project-check")?.enabled).toBe(true);
    expect(isComposerManagedSkill(byName.get("project-check")!)).toBe(false);

    const dcim = byName.get("dcim-triage")!;
    expect(dcim.enabled).toBe(true);
    expect(isComposerManagedSkill(dcim)).toBe(true);
    expect(dcim.managedSkillId).toBe(dcimSkillId);
    expect(dcim.managedDigest).toBe("dig-dcim-1");

    expect(byName.get("other-tag-only")?.enabled).toBe(false);
    expect(byName.get("other-env-only")?.enabled).toBe(false);

    const manual = byName.get("deploy-prod")!;
    expect(manual.enabled).toBe(true);
    expect(manual.userInvocationOnly).toBe(true);
    expect(manual.userInvocable).toBe(true);

    const agentOnly = byName.get("internal-helper")!;
    expect(agentOnly.enabled).toBe(true);
    expect(agentOnly.userInvocable).toBe(false);
  });

  it("respects environment/project/thread disabledManagedSkillIds preferences and excludes exported duplicates", () => {
    const skId = SkillId.make("sk-review");
    const syncedState: SkillSyncedState = {
      environmentId: ENV_A,
      definitions: [makeManagedDefinition({ id: skId, name: "review", digest: "dig-1" })],
      installations: [
        makeInstallation(skId, "dig-1", {
          cliExports: [
            {
              targetId: "directory:shared",
              directory: "/home/user/.agents/skills",
              entryName: "review",
              exportedDigest: "dig-1",
              status: "exported",
            },
          ],
        }),
      ],
      releases: [makeRelease(skId, "review", "dig-1")],
    };
    const provider = makeProvider(ProviderDriverKind.make("codex"), [
      {
        name: "review",
        path: "/home/user/.agents/skills/review/SKILL.md",
        scope: "user",
        enabled: true,
      },
    ]);

    const disabledByEnv = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: provider,
      cwd: "/workspace/app",
      tagRegistry,
      repositoryKeys: [],
      scratchTagIds: [],
      serverSettings: {
        disabledManagedSkillIds: [skId],
        disabledSkills: [],
        projectSettingsOverrides: {},
        skillSyncBridgeOptIn: false,
      },
      projectId: PROJECT_ID,
      threadToolOverrides: null,
    });

    // Only one entry for `review` (no leaked exported duplicate) and disabled by environment preference.
    expect(disabledByEnv.filter((s) => s.name === "review")).toHaveLength(1);
    expect(disabledByEnv.find((s) => s.name === "review")?.enabled).toBe(false);

    // Re-enabled by thread override inside eligible scope.
    const enabledByThread = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: provider,
      cwd: "/workspace/app",
      tagRegistry,
      repositoryKeys: [],
      scratchTagIds: [],
      serverSettings: {
        disabledManagedSkillIds: [skId],
        disabledSkills: [],
        projectSettingsOverrides: {},
        skillSyncBridgeOptIn: false,
      },
      projectId: PROJECT_ID,
      threadToolOverrides: { managedSkillIds: { [skId]: true } },
    });
    expect(enabledByThread.find((s) => s.name === "review")?.enabled).toBe(true);
  });
});
