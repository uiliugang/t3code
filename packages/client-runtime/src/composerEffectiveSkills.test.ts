import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveRepositoryKey,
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

import {
  isComposerManagedSkill,
  resolveComposerEffectiveSkills,
  resolveComposerThreadSkillContext,
} from "./composerEffectiveSkills.ts";
import {
  findUserInvocableProviderSkill,
  getProviderSlashCommandsForSlashMenu,
} from "./providerSkills.ts";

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
  slashCommands: ServerProvider["slashCommands"] = [],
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
    slashCommands,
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

  it("B3: ignores auto scratch tags, honors manual scratch tags and inheritedParentTagIds, and resolves worktree bindings via sourcePathAtBind", () => {
    const repoIdentity = {
      canonicalKey: "github.com/acme/dcim-service",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/dcim-service.git",
      },
      displayName: "acme/dcim-service",
    };
    const otherIdentity = {
      canonicalKey: "github.com/acme/unrelated-project",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/unrelated-project.git",
      },
      displayName: "acme/unrelated-project",
    };
    const projectDcimId = ProjectId.make("proj-dcim");
    const projectUnrelatedId = ProjectId.make("proj-unrelated");
    const canonicalDcimKey = resolveRepositoryKey({
      environmentId: ENV_A,
      workspaceRoot: "/repos/dcim-service",
      repositoryIdentity: repoIdentity,
    });
    const projects = [
      {
        id: projectDcimId,
        environmentId: ENV_A,
        title: "dcim-service",
        workspaceRoot: "/repos/dcim-service",
        repositoryIdentity: repoIdentity,
      },
      {
        id: projectUnrelatedId,
        environmentId: ENV_A,
        title: "unrelated",
        workspaceRoot: "/repos/unrelated",
        repositoryIdentity: otherIdentity,
      },
    ];

    // 1. Auto scratch tags must NEVER authorize tag-scoped skills.
    const autoCtx = resolveComposerThreadSkillContext({
      environmentId: ENV_A,
      projects,
      activeProjectId: null,
      activeThreadShell: {
        scratchTags: { tagIds: [TAG_DCIM], source: "auto", updatedAt: NOW },
      },
      draftInitialScratchTagIds: [TAG_DCIM],
    });
    expect(autoCtx.scratchTagIds).toEqual([]);

    // 2. Manual scratch tags authorize skills; inheritedParentTagIds also propagate.
    const manualCtx = resolveComposerThreadSkillContext({
      environmentId: ENV_A,
      projects,
      activeProjectId: null,
      activeThreadShell: {
        scratchTags: { tagIds: [TAG_DCIM], source: "manual", updatedAt: NOW },
      },
      inheritedParentTagIds: [TAG_OTHER],
    });
    expect(manualCtx.scratchTagIds).toEqual([TAG_DCIM]);
    expect(manualCtx.inheritedParentTagIds).toEqual([TAG_OTHER]);

    // 3. Worktree bindings resolve via sourcePathAtBind -> single-repo canonical key,
    //    never checkoutRoot and without overlaying activeProjectId's unrelated root.
    const boundCtx = resolveComposerThreadSkillContext({
      environmentId: ENV_A,
      projects,
      activeProjectId: projectUnrelatedId,
      activeThreadShell: {
        projectId: projectUnrelatedId,
        workspace: {
          mode: "worktree",
          resources: [
            {
              id: "res-1",
              alias: "dcim",
              sourcePath: "/repos/dcim-service",
              checkoutRoot: "/tmp/worktrees/dcim-wt-123",
              mode: "worktree",
              status: "ready",
            },
          ],
          bindings: [
            {
              resourceId: "res-1",
              alias: "dcim",
              sourcePathAtBind: "/repos/dcim-service/",
              checkoutRootAtBind: "/tmp/worktrees/dcim-wt-123",
            },
          ],
        } as unknown as NonNullable<
          Parameters<typeof resolveComposerThreadSkillContext>[0]["activeThreadShell"]
        >["workspace"],
      },
    });
    expect(boundCtx.repositoryKeys).toEqual([canonicalDcimKey]);

    // Verify end-to-end effective skill resolution with auto vs manual vs inherited tags.
    const dcimSkillId = SkillId.make("sk-dcim-b3");
    const parentSkillId = SkillId.make("sk-parent-b3");
    const syncedState: SkillSyncedState = {
      environmentId: ENV_A,
      definitions: [
        makeManagedDefinition({
          id: dcimSkillId,
          name: "dcim-only",
          digest: "dig-dcim-b3",
          tags: { mode: "selected", ids: [TAG_DCIM] },
        }),
        makeManagedDefinition({
          id: parentSkillId,
          name: "parent-only",
          digest: "dig-parent-b3",
          tags: { mode: "selected", ids: [TAG_OTHER] },
        }),
      ],
      installations: [
        makeInstallation(dcimSkillId, "dig-dcim-b3"),
        makeInstallation(parentSkillId, "dig-parent-b3"),
      ],
      releases: [
        makeRelease(dcimSkillId, "dcim-only", "dig-dcim-b3"),
        makeRelease(parentSkillId, "parent-only", "dig-parent-b3"),
      ],
    };
    const provider = makeProvider(ProviderDriverKind.make("codex"), []);
    const customTagRegistry = {
      tagsById: tagRegistry.tagsById,
      tagIdsByRepositoryKey: new Map<string, ReadonlyArray<TagId>>([
        [canonicalDcimKey, [TAG_DCIM]],
      ]),
    };

    const withAuto = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: provider,
      cwd: null,
      tagRegistry: customTagRegistry,
      repositoryKeys: autoCtx.repositoryKeys,
      scratchTagIds: autoCtx.scratchTagIds,
      inheritedParentTagIds: autoCtx.inheritedParentTagIds,
      serverSettings: null,
      projectId: null,
      threadToolOverrides: null,
    });
    expect(withAuto.find((s) => s.name === "dcim-only")?.enabled).toBe(false);

    const withManualAndInherited = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: provider,
      cwd: null,
      tagRegistry: customTagRegistry,
      repositoryKeys: manualCtx.repositoryKeys,
      scratchTagIds: manualCtx.scratchTagIds,
      inheritedParentTagIds: manualCtx.inheritedParentTagIds,
      serverSettings: null,
      projectId: null,
      threadToolOverrides: null,
    });
    expect(withManualAndInherited.find((s) => s.name === "dcim-only")?.enabled).toBe(true);
    expect(withManualAndInherited.find((s) => s.name === "parent-only")?.enabled).toBe(true);

    const withWorktreeBinding = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: provider,
      cwd: "/tmp/worktrees/dcim-wt-123",
      tagRegistry: customTagRegistry,
      repositoryKeys: boundCtx.repositoryKeys,
      scratchTagIds: boundCtx.scratchTagIds,
      inheritedParentTagIds: boundCtx.inheritedParentTagIds,
      serverSettings: null,
      projectId: projectUnrelatedId,
      threadToolOverrides: null,
    });
    expect(withWorktreeBinding.find((s) => s.name === "dcim-only")?.enabled).toBe(true);
  });

  it("B4: excludes internal managed paths before project classification and falls back to cwd containment when scope is absent", () => {
    const deployId = SkillId.make("sk-deploy");
    const reviewId = SkillId.make("sk-review-b4");
    const syncedState: SkillSyncedState = {
      environmentId: ENV_A,
      definitions: [
        makeManagedDefinition({ id: deployId, name: "deploy", digest: "dig-deploy" }),
        makeManagedDefinition({ id: reviewId, name: "review", digest: "dig-review" }),
      ],
      installations: [
        makeInstallation(deployId, "dig-deploy"),
        makeInstallation(reviewId, "dig-review"),
      ],
      releases: [
        makeRelease(deployId, "deploy", "dig-deploy"),
        makeRelease(reviewId, "review", "dig-review"),
      ],
    };

    const provider = makeProvider(ProviderDriverKind.make("claudeAgent"), [
      // Projection & internal storage dirs reported with scope: "local" must NEVER shadow managed skills.
      {
        name: "deploy",
        path: "/home/user/.t3/userdata/skills/projections/claude-1/deploy/SKILL.md",
        scope: "local",
        enabled: true,
      },
      {
        name: "active-leak",
        path: "/home/user/.t3/userdata/skills/active/active-leak/SKILL.md",
        scope: "local",
        enabled: true,
      },
      {
        name: "working-leak",
        path: "/home/user/.t3/userdata/skills/working/working-leak/SKILL.md",
        scope: "local",
        enabled: true,
      },
      {
        name: "custom-state-leak",
        path: "/custom/state/skills/temp-cache/custom-state-leak/SKILL.md",
        scope: "local",
        enabled: true,
      },
      // Missing scope inside input.cwd must be treated as a project skill and shadow managed `review`.
      {
        name: "review",
        path: "/workspace/app/.claude/skills/review/SKILL.md",
        enabled: true,
      },
      // Project skill named `staging` under `.claude/skills/staging/SKILL.md` must NOT be misclassified as internal storage.
      {
        name: "staging",
        path: "/workspace/app/.claude/skills/staging/SKILL.md",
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
      stateDir: "/custom/state",
      tagRegistry,
      repositoryKeys: [],
      scratchTagIds: [],
      serverSettings: null,
      projectId: PROJECT_ID,
      threadToolOverrides: null,
    });

    // Under Claude native projection, managed `deploy` exposes `t3:deploy` with alias `deploy`.
    const deployEntries = skills.filter((s) => s.name === "t3:deploy");
    expect(deployEntries).toHaveLength(1);
    expect(deployEntries[0]?.enabled).toBe(true);
    expect(deployEntries[0]?.aliases).toEqual(["deploy"]);
    expect(isComposerManagedSkill(deployEntries[0]!)).toBe(true);

    expect(skills.find((s) => s.name === "active-leak")).toBeUndefined();
    expect(skills.find((s) => s.name === "working-leak")).toBeUndefined();
    expect(skills.find((s) => s.name === "custom-state-leak")).toBeUndefined();

    // Project skill (missing scope, inside cwd) shadows the managed `review` skill.
    const enabledReview = skills.filter((s) => s.name === "review" && s.enabled);
    expect(enabledReview).toHaveLength(1);
    expect(isComposerManagedSkill(enabledReview[0]!)).toBe(false);
    expect(enabledReview[0]?.managedOrigin).toBe("project");
    const managedReview = skills.find((s) => s.name === "t3:review" && isComposerManagedSkill(s));
    expect(managedReview?.enabled).toBe(false);
    expect(managedReview?.aliases).toEqual(["review"]);

    const stagingProjectSkill = skills.find((s) => s.name === "staging");
    expect(stagingProjectSkill?.enabled).toBe(true);
    expect(stagingProjectSkill?.managedOrigin).toBe("project");
  });

  it("M1: exposes t3:<name> + aliases on Claude, filters disabled/out-of-scope managed slash commands, and protects same-name project skills", () => {
    const enabledManagedId = SkillId.make("sk-dcim");
    const disabledManagedId = SkillId.make("sk-disabled");
    const outOfScopeManagedId = SkillId.make("sk-other-tag");
    const shadowedManagedId = SkillId.make("sk-shadowed");

    const syncedState: SkillSyncedState = {
      environmentId: ENV_A,
      definitions: [
        makeManagedDefinition({
          id: enabledManagedId,
          name: "dcim",
          digest: "dig-dcim",
          tags: { mode: "selected", ids: [TAG_DCIM] },
        }),
        makeManagedDefinition({
          id: disabledManagedId,
          name: "stale-export",
          digest: "dig-disabled",
        }),
        makeManagedDefinition({
          id: outOfScopeManagedId,
          name: "restricted-ops",
          digest: "dig-restricted",
          tags: { mode: "selected", ids: [TAG_OTHER] },
        }),
        makeManagedDefinition({
          id: shadowedManagedId,
          name: "review",
          digest: "dig-review",
        }),
      ],
      installations: [
        makeInstallation(enabledManagedId, "dig-dcim"),
        makeInstallation(disabledManagedId, "dig-disabled"),
        makeInstallation(outOfScopeManagedId, "dig-restricted"),
        makeInstallation(shadowedManagedId, "dig-review"),
      ],
      releases: [
        makeRelease(enabledManagedId, "dcim", "dig-dcim"),
        makeRelease(disabledManagedId, "stale-export", "dig-disabled"),
        makeRelease(outOfScopeManagedId, "restricted-ops", "dig-restricted"),
        makeRelease(shadowedManagedId, "review", "dig-review"),
      ],
    };

    const claudeSlashCommands = [
      { name: "t3:dcim", description: "managed projection" },
      { name: "dcim", description: "exported alias" },
      { name: "t3:stale-export", description: "stale managed projection" },
      { name: "stale-export", description: "stale ~/.claude/skills export" },
      { name: "t3:restricted-ops", description: "out-of-scope projection" },
      { name: "restricted-ops", description: "out-of-scope export" },
      { name: "t3:review", description: "shadowed managed projection" },
      { name: "review", description: "project skill command" },
      { name: "compact", description: "native command" },
    ];
    const claudeProvider = makeProvider(
      ProviderDriverKind.make("claudeAgent"),
      [
        {
          name: "review",
          path: "/workspace/app/.claude/skills/review/SKILL.md",
          scope: "project",
          enabled: true,
        },
      ],
      claudeSlashCommands,
    );

    const claudeSkills = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: claudeProvider,
      cwd: "/workspace/app",
      tagRegistry,
      repositoryKeys: ["repo:dcim"],
      scratchTagIds: [],
      serverSettings: {
        disabledManagedSkillIds: [disabledManagedId],
        disabledSkills: [],
        projectSettingsOverrides: {},
        skillSyncBridgeOptIn: false,
      },
      projectId: PROJECT_ID,
      threadToolOverrides: null,
    });

    const dcim = claudeSkills.find((s) => s.managedSkillId === enabledManagedId);
    expect(dcim?.name).toBe("t3:dcim");
    expect(dcim?.aliases).toEqual(["dcim"]);
    expect(dcim?.enabled).toBe(true);

    // Lookup finds managed Claude skill via both invocationName and declaredName alias.
    expect(findUserInvocableProviderSkill(claudeSkills, "t3:dcim")).toBe(dcim);
    expect(findUserInvocableProviderSkill(claudeSkills, "dcim")).toBe(dcim);

    // Same-name enabled project skill wins over disabled managed alias.
    const projectReview = claudeSkills.find(
      (s) => s.name === "review" && s.managedOrigin === "project",
    );
    expect(findUserInvocableProviderSkill(claudeSkills, "review")).toBe(projectReview);

    // On Claude, both enabled skills' aliases and disabled/out-of-scope managed export commands are filtered out.
    const visibleClaudeCommands = getProviderSlashCommandsForSlashMenu(
      claudeSlashCommands,
      claudeSkills,
      ProviderDriverKind.make("claudeAgent"),
      true,
    );
    expect(visibleClaudeCommands.map((cmd) => cmd.name)).toEqual(["compact"]);

    // On Antigravity (nativeCommandsShadowSkills = true), disabled managed export commands are still blocked,
    // while a same-name enabled project skill's command is NOT blocked.
    const agyProvider = makeProvider(
      ProviderDriverKind.make("antigravity"),
      [
        {
          name: "review",
          path: "/workspace/app/.agents/skills/review/SKILL.md",
          scope: "project",
          enabled: true,
        },
      ],
      [
        { name: "stale-export" },
        { name: "restricted-ops" },
        { name: "review" },
        { name: "compact" },
      ],
    );
    const agySkills = resolveComposerEffectiveSkills({
      environmentId: ENV_A,
      skillSyncSupported: true,
      skillSyncedState: syncedState,
      providerStatus: agyProvider,
      cwd: "/workspace/app",
      tagRegistry,
      repositoryKeys: ["repo:dcim"],
      scratchTagIds: [],
      serverSettings: {
        disabledManagedSkillIds: [disabledManagedId],
        disabledSkills: [],
        projectSettingsOverrides: {},
        skillSyncBridgeOptIn: false,
      },
      projectId: PROJECT_ID,
      threadToolOverrides: null,
    });
    // Non-Claude providers keep declaredName without aliases.
    const agyDcim = agySkills.find((s) => s.managedSkillId === enabledManagedId);
    expect(agyDcim?.name).toBe("dcim");
    expect(agyDcim?.aliases).toBeUndefined();

    const visibleAgyCommands = getProviderSlashCommandsForSlashMenu(
      agyProvider.slashCommands,
      agySkills,
      ProviderDriverKind.make("antigravity"),
      true,
    );
    expect(visibleAgyCommands.map((cmd) => cmd.name)).toEqual(["review", "compact"]);
  });
});
