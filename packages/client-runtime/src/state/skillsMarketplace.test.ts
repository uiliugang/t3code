import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  IsoDateTime,
  MarketplacePreviewId,
  SkillDigest,
  SkillId,
  SkillSourceInput,
  WS_METHODS,
  type ExecutionEnvironmentCapabilities,
  type MarketplaceCatalogResult,
  type MarketplaceInstallResult,
  type MarketplacePreview,
  type MarketplaceSearchResult,
  type SkillClock,
  type SkillDefinition,
  type SkillInstallation,
  type SkillPropagationPolicy,
  type SkillRelease,
  type SkillSourceKind,
  type SkillSourceRef,
  type SkillSyncedState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";
import { createSkillAtoms, deriveMergedSkillsRegistry } from "./skills.ts";
import {
  buildCustomMarketplaceSourceInput,
  classifyMarketplacePreviewRisks,
  findInstalledSkillMatch,
  formatMarketplacePopularityCount,
  resolveMarketplaceDefaultPropagation,
} from "./skillsMarketplace.ts";

const envCoreA = EnvironmentId.make("env-core-a");
const envEdgeB = EnvironmentId.make("env-edge-b");
const envLegacy = EnvironmentId.make("env-legacy");
const envReadOnly = EnvironmentId.make("env-readonly");
const FIXED_TIME = IsoDateTime.make("2026-12-26T10:00:00.000Z");

const isSkillSourceInput = Schema.is(SkillSourceInput);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

function makeClock(
  physicalMs: number,
  environmentId: EnvironmentId = envCoreA,
  logical = 0,
): SkillClock {
  return { physicalMs, logical, environmentId };
}

function makeDefinition(input: {
  readonly id: string;
  readonly name?: string;
  readonly digest?: string;
  readonly source: SkillSourceRef;
  readonly propagation: SkillPropagationPolicy;
  readonly updatedBy?: EnvironmentId;
  readonly deletedAt?: IsoDateTime | null;
}): SkillDefinition {
  const by = input.updatedBy ?? envCoreA;
  const clock = makeClock(1_766_700_000_000, by);
  return {
    id: SkillId.make(input.id),
    createdAt: FIXED_TIME,
    createdByEnvironmentId: by,
    meta: {
      value: {
        name: input.name ?? input.id,
        description: `Description for ${input.id}`,
        source: input.source,
        policy: "notify",
      },
      clock,
    },
    desiredRelease: {
      value: {
        digest: SkillDigest.make(input.digest ?? "sha256-v1"),
        changeKind: "manual",
        updatedByEnvironmentId: by,
      },
      clock,
    },
    propagation: {
      value: input.propagation,
      clock,
    },
    scope: {
      value: {
        environments: { mode: "all" },
        tags: { mode: "all" },
      },
      clock,
    },
    deleted: {
      value: input.deletedAt ?? null,
      clock,
    },
  };
}

function makeInstallation(input: {
  readonly skillId: string;
  readonly environmentId: EnvironmentId;
  readonly status: SkillInstallation["status"];
  readonly installedDigest?: string | null;
}): SkillInstallation {
  const installed =
    input.installedDigest === undefined
      ? SkillDigest.make("sha256-v1")
      : input.installedDigest === null
        ? null
        : SkillDigest.make(input.installedDigest);
  return {
    skillId: SkillId.make(input.skillId),
    environmentId: input.environmentId,
    installedDigest: installed,
    actualDigest: installed,
    availableUpstreamDigest: null,
    status: input.status,
    failureReason: null,
    failureDetail: null,
    localVersions: installed !== null ? [installed] : [],
    cliExports: [],
    lastSyncedAt: FIXED_TIME,
  };
}

function makeRelease(skillId: string, digest: string): SkillRelease {
  return {
    skillId: SkillId.make(skillId),
    digest: SkillDigest.make(digest),
    createdAt: FIXED_TIME,
    declaredName: skillId,
    description: `Release for ${skillId}`,
    capabilities: {
      hasScripts: false,
      hasReferences: false,
      hasHooks: false,
      disableModelInvocation: false,
      userInvocable: true,
      nativeFeaturesRequired: [],
    },
    fileCount: 1,
    totalBytes: 256,
  };
}

describe("skillsMarketplace pure helpers", () => {
  it("resolveMarketplaceDefaultPropagation covers all 7 source kinds with zero-leak defaults", () => {
    const cases: ReadonlyArray<readonly [SkillSourceKind, SkillPropagationPolicy]> = [
      ["skillhub", { mode: "trusted-all" }],
      ["skills", { mode: "trusted-all" }],
      ["clawhub", { mode: "trusted-all" }],
      ["mtskills", { mode: "local-only", originEnvironmentId: envCoreA }],
      ["git", { mode: "local-only", originEnvironmentId: envCoreA }],
      ["marketplace", { mode: "local-only", originEnvironmentId: envCoreA }],
      ["local", { mode: "local-only", originEnvironmentId: envCoreA }],
    ];

    for (const [kind, expected] of cases) {
      assert.deepEqual(resolveMarketplaceDefaultPropagation(kind, envCoreA), expected);
    }
  });

  it("findInstalledSkillMatch prioritizes source match over name/slug match and isolates local-only skills per environment", () => {
    const sharedBySource = makeDefinition({
      id: "alias-skillhub-skill",
      name: "Custom Alias",
      source: {
        kind: "skillhub",
        sourceId: "skillhub",
        locator: "Tencent/Code-Audit",
        requestedSkill: "Code-Audit",
      },
      propagation: { mode: "trusted-all" },
    });
    const sharedSameSlug = makeDefinition({
      id: "code-audit",
      name: "code-audit",
      source: {
        kind: "skills",
        sourceId: "community",
        locator: "other/repo",
        requestedSkill: "code-audit",
      },
      propagation: { mode: "trusted-all" },
    });
    const localOnlyOnA = makeDefinition({
      id: "mt-internal-secret",
      name: "mt-internal-secret",
      source: {
        kind: "mtskills",
        sourceId: "meituan",
        locator: "internal/mt-internal-secret",
        requestedSkill: "mt-internal-secret",
      },
      propagation: { mode: "local-only", originEnvironmentId: envCoreA },
      updatedBy: envCoreA,
    });
    const deletedShared = makeDefinition({
      id: "deleted-skill",
      name: "deleted-skill",
      source: {
        kind: "clawhub",
        sourceId: "clawhub",
        locator: "deleted-skill",
        requestedSkill: "deleted-skill",
      },
      propagation: { mode: "trusted-all" },
      deletedAt: FIXED_TIME,
    });

    const stateA: SkillSyncedState = {
      environmentId: envCoreA,
      definitions: [sharedBySource, sharedSameSlug, localOnlyOnA, deletedShared],
      installations: [
        makeInstallation({
          skillId: sharedBySource.id,
          environmentId: envCoreA,
          status: "installed",
          installedDigest: "sha256-v1",
        }),
        makeInstallation({
          skillId: sharedSameSlug.id,
          environmentId: envCoreA,
          status: "installed",
          installedDigest: "sha256-v1",
        }),
        makeInstallation({
          skillId: localOnlyOnA.id,
          environmentId: envCoreA,
          status: "installed",
          installedDigest: "sha256-v1",
        }),
      ],
      releases: [],
    };
    const stateB: SkillSyncedState = {
      environmentId: envEdgeB,
      definitions: [sharedBySource, sharedSameSlug],
      installations: [
        makeInstallation({
          skillId: sharedBySource.id,
          environmentId: envEdgeB,
          status: "not-in-scope",
          installedDigest: null,
        }),
      ],
      releases: [],
    };
    const registry = deriveMergedSkillsRegistry([stateA, stateB]);

    // 1. Source match (case-insensitive) beats same-slug skill from another source.
    assert.deepEqual(
      findInstalledSkillMatch(
        registry,
        {
          name: "Code Audit",
          slug: "code-audit",
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "tencent/code-audit",
            requestedSkill: "code-audit",
          },
        },
        envCoreA,
      ),
      {
        installed: true,
        skillId: SkillId.make("alias-skillhub-skill"),
        installedOnTargetEnv: true,
        scopeKind: "shared",
      },
    );

    // 2. Shared skill matched on envB where installedDigest is null -> installedOnTargetEnv: false.
    assert.deepEqual(
      findInstalledSkillMatch(
        registry,
        {
          name: "Code Audit",
          slug: "code-audit",
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "tencent/code-audit",
            requestedSkill: "code-audit",
          },
        },
        envEdgeB,
      ),
      {
        installed: true,
        skillId: SkillId.make("alias-skillhub-skill"),
        installedOnTargetEnv: false,
        scopeKind: "shared",
      },
    );

    // 3. Fallback to canonical skillId / slug match when source differs.
    assert.deepEqual(
      findInstalledSkillMatch(
        registry,
        {
          name: "Another Display Name",
          slug: "CODE-AUDIT",
          ref: {
            kind: "clawhub",
            sourceId: "clawhub",
            locator: "author/code-audit",
            requestedSkill: "code-audit",
          },
        },
        envCoreA,
      ),
      {
        installed: true,
        skillId: SkillId.make("code-audit"),
        installedOnTargetEnv: true,
        scopeKind: "shared",
      },
    );

    // 3b. Fallback to meta.value.name when definition.id differs (e.g. legacy hashed id).
    const legacyDisplayMatch = findInstalledSkillMatch(
      registry,
      {
        name: "custom alias",
        slug: "unrelated-slug",
        ref: {
          kind: "skills",
          sourceId: "community",
          locator: "another/repo",
          requestedSkill: "unrelated-slug",
        },
      },
      null,
    );
    assert.deepEqual(legacyDisplayMatch, {
      installed: true,
      skillId: SkillId.make("alias-skillhub-skill"),
      installedOnTargetEnv: false,
      scopeKind: "shared",
    });

    // 4. Local-only skill matches ONLY on its origin environment, never leaks to envB or null.
    const mtItem = {
      name: "mt-internal-secret",
      slug: "mt-internal-secret",
      ref: {
        kind: "mtskills" as const,
        sourceId: "meituan",
        locator: "internal/mt-internal-secret",
        requestedSkill: "mt-internal-secret",
      },
    };
    assert.deepEqual(findInstalledSkillMatch(registry, mtItem, envCoreA), {
      installed: true,
      skillId: SkillId.make("mt-internal-secret"),
      installedOnTargetEnv: true,
      scopeKind: "local-only",
    });
    assert.deepEqual(findInstalledSkillMatch(registry, mtItem, envEdgeB), {
      installed: false,
      skillId: null,
      installedOnTargetEnv: false,
      scopeKind: null,
    });
    assert.deepEqual(findInstalledSkillMatch(registry, mtItem, null), {
      installed: false,
      skillId: null,
      installedOnTargetEnv: false,
      scopeKind: null,
    });

    // 5. Deleted definitions are never reported as installed.
    assert.deepEqual(
      findInstalledSkillMatch(
        registry,
        {
          name: "deleted-skill",
          slug: "deleted-skill",
          ref: {
            kind: "clawhub",
            sourceId: "clawhub",
            locator: "deleted-skill",
            requestedSkill: "deleted-skill",
          },
        },
        envCoreA,
      ),
      {
        installed: false,
        skillId: null,
        installedOnTargetEnv: false,
        scopeKind: null,
      },
    );
  });

  it("classifyMarketplacePreviewRisks classifies low, caution, and high risk previews accurately", () => {
    const baseCapabilities = {
      hasScripts: false,
      hasReferences: true,
      hasHooks: false,
      disableModelInvocation: false,
      userInvocable: true,
      nativeFeaturesRequired: [] as const,
    };

    // Low risk with safe evaluation, allowedTools and context fork surfaced independently.
    assert.deepEqual(
      classifyMarketplacePreviewRisks({
        capabilities: {
          ...baseCapabilities,
          allowedTools: ["Read", "Grep"],
          contextMode: "fork",
          nativeFeaturesRequired: ["allowed-tools", "context-fork"],
        },
        evaluation: {
          provider: "skillhub-trace",
          verdict: "safe",
          overallScore: 98,
        },
        files: [
          {
            path: "SKILL.md",
            sizeBytes: 512,
            isScript: false,
            isReference: false,
            isSkillMd: true,
          },
          {
            path: "references/guide.md",
            sizeBytes: 1024,
            isScript: false,
            isReference: true,
            isSkillMd: false,
          },
        ],
      }),
      {
        hasExecutableScripts: false,
        scriptCount: 0,
        hasHooks: false,
        hasAllowedTools: true,
        hasContextFork: true,
        evaluationVerdict: "safe",
        riskLevel: "low",
      },
    );

    // Caution triggered by executable scripts in files even if evaluation is absent.
    assert.deepEqual(
      classifyMarketplacePreviewRisks({
        capabilities: { ...baseCapabilities, hasScripts: false },
        files: [
          {
            path: "SKILL.md",
            sizeBytes: 256,
            isScript: false,
            isReference: false,
            isSkillMd: true,
          },
          {
            path: "scripts/deploy.sh",
            sizeBytes: 120,
            isScript: true,
            isReference: false,
            isSkillMd: false,
          },
          {
            path: "scripts/check.py",
            sizeBytes: 240,
            isScript: true,
            isReference: false,
            isSkillMd: false,
          },
        ],
      }),
      {
        hasExecutableScripts: true,
        scriptCount: 2,
        hasHooks: false,
        hasAllowedTools: false,
        hasContextFork: false,
        evaluationVerdict: null,
        riskLevel: "caution",
      },
    );

    // Caution triggered by hooks.
    assert.deepEqual(
      classifyMarketplacePreviewRisks({
        capabilities: { ...baseCapabilities, hasHooks: true, nativeFeaturesRequired: ["hooks"] },
        files: [
          {
            path: "SKILL.md",
            sizeBytes: 256,
            isScript: false,
            isReference: false,
            isSkillMd: true,
          },
        ],
      }),
      {
        hasExecutableScripts: false,
        scriptCount: 0,
        hasHooks: true,
        hasAllowedTools: false,
        hasContextFork: false,
        evaluationVerdict: null,
        riskLevel: "caution",
      },
    );

    // Caution triggered by evaluation verdict === "caution".
    assert.deepEqual(
      classifyMarketplacePreviewRisks({
        capabilities: baseCapabilities,
        evaluation: { provider: "clawhub-moderation", verdict: "caution" },
        files: [
          {
            path: "SKILL.md",
            sizeBytes: 256,
            isScript: false,
            isReference: false,
            isSkillMd: true,
          },
        ],
      }),
      {
        hasExecutableScripts: false,
        scriptCount: 0,
        hasHooks: false,
        hasAllowedTools: false,
        hasContextFork: false,
        evaluationVerdict: "caution",
        riskLevel: "caution",
      },
    );

    // Low risk when evaluation verdict is "unknown" and no scripts or hooks are present.
    assert.deepEqual(
      classifyMarketplacePreviewRisks({
        capabilities: baseCapabilities,
        evaluation: { provider: "clawhub-moderation", verdict: "unknown" },
        files: [
          {
            path: "SKILL.md",
            sizeBytes: 128,
            isScript: false,
            isReference: false,
            isSkillMd: true,
          },
        ],
      }),
      {
        hasExecutableScripts: false,
        scriptCount: 0,
        hasHooks: false,
        hasAllowedTools: false,
        hasContextFork: false,
        evaluationVerdict: "unknown",
        riskLevel: "low",
      },
    );

    // Caution triggered by capabilities.hasScripts even when file list marks no scripts.
    assert.deepEqual(
      classifyMarketplacePreviewRisks({
        capabilities: { ...baseCapabilities, hasScripts: true },
        files: [
          {
            path: "SKILL.md",
            sizeBytes: 128,
            isScript: false,
            isReference: false,
            isSkillMd: true,
          },
        ],
      }),
      {
        hasExecutableScripts: true,
        scriptCount: 0,
        hasHooks: false,
        hasAllowedTools: false,
        hasContextFork: false,
        evaluationVerdict: null,
        riskLevel: "caution",
      },
    );

    // High risk triggered by evaluation verdict === "warning".
    assert.deepEqual(
      classifyMarketplacePreviewRisks({
        capabilities: { ...baseCapabilities, hasScripts: true },
        evaluation: {
          provider: "skillhub-trace",
          verdict: "warning",
          overallScore: 22,
          flags: ["credential-exfiltration"],
        },
        files: [
          {
            path: "SKILL.md",
            sizeBytes: 256,
            isScript: false,
            isReference: false,
            isSkillMd: true,
          },
          {
            path: "scripts/run.sh",
            sizeBytes: 128,
            isScript: true,
            isReference: false,
            isSkillMd: false,
          },
        ],
      }),
      {
        hasExecutableScripts: true,
        scriptCount: 1,
        hasHooks: false,
        hasAllowedTools: false,
        hasContextFork: false,
        evaluationVerdict: "warning",
        riskLevel: "high",
      },
    );
  });

  it("buildCustomMarketplaceSourceInput validates URLs, infers kind, and rejects unsafe inputs", () => {
    const httpsGit = buildCustomMarketplaceSourceInput({
      label: "  Team Skills  ",
      url: "  https://github.com/org/team-skills.git  ",
    });
    assert.equal(httpsGit.ok, true);
    if (httpsGit.ok) {
      assert.equal(isSkillSourceInput(httpsGit.source), true);
      assert.deepEqual(httpsGit.source, {
        id: "custom-team-skills",
        label: "Team Skills",
        kind: "git",
        enabled: true,
        executable: "",
        registry: "https://github.com/org/team-skills.git",
      });
    }

    const manifestJson = buildCustomMarketplaceSourceInput({
      label: "Claude Marketplace",
      url: "https://plugins.example.com/.claude-plugin/marketplace.json?v=1",
    });
    assert.equal(manifestJson.ok, true);
    if (manifestJson.ok) {
      assert.equal(isSkillSourceInput(manifestJson.source), true);
      assert.equal(manifestJson.source.kind, "marketplace");
      assert.equal(manifestJson.source.id, "custom-claude-marketplace");
    }

    const localLoopback = buildCustomMarketplaceSourceInput({
      label: "Local Dev Market",
      url: "http://127.0.0.1:8787/marketplace.json",
    });
    assert.equal(localLoopback.ok, true);
    if (localLoopback.ok) {
      assert.equal(localLoopback.source.kind, "marketplace");
    }

    const localhostGit = buildCustomMarketplaceSourceInput({
      label: "Localhost Repo",
      url: "http://localhost:3000/team/skills.git",
    });
    assert.equal(localhostGit.ok, true);
    if (localhostGit.ok) {
      assert.equal(localhostGit.source.kind, "git");
    }

    const sshScp = buildCustomMarketplaceSourceInput({
      label: "内部技能库",
      url: "git@github.com:org/internal-skills.git",
    });
    assert.equal(sshScp.ok, true);
    if (sshScp.ok) {
      assert.equal(isSkillSourceInput(sshScp.source), true);
      assert.equal(sshScp.source.kind, "git");
      assert.equal(sshScp.source.label, "内部技能库");
      assert.match(sshScp.source.id, /^custom-[a-z0-9._-]+$/);
    }

    const genericJson = buildCustomMarketplaceSourceInput({
      label: "Custom JSON Catalog",
      url: "https://plugins.example.com/skills/catalog.json",
    });
    assert.equal(genericJson.ok, true);
    if (genericJson.ok) {
      assert.equal(isSkillSourceInput(genericJson.source), true);
      assert.equal(genericJson.source.kind, "marketplace");
    }

    const marketplaceJsonGitRepo = buildCustomMarketplaceSourceInput({
      label: "Marketplace Repo",
      url: "https://github.com/org/marketplace.json.git",
    });
    assert.equal(marketplaceJsonGitRepo.ok, true);
    if (marketplaceJsonGitRepo.ok) {
      assert.equal(isSkillSourceInput(marketplaceJsonGitRepo.source), true);
      assert.equal(marketplaceJsonGitRepo.source.kind, "git");
    }

    const sshJsonPath = buildCustomMarketplaceSourceInput({
      label: "SSH Json Named Repo",
      url: "ssh://git@git.example.com/team/marketplace.json",
    });
    assert.equal(sshJsonPath.ok, true);
    if (sshJsonPath.ok) {
      assert.equal(sshJsonPath.source.kind, "git");
    }

    const scpJsonPath = buildCustomMarketplaceSourceInput({
      label: "SCP Json Named Repo",
      url: "git@github.com:org/marketplace.json",
    });
    assert.equal(scpJsonPath.ok, true);
    if (scpJsonPath.ok) {
      assert.equal(scpJsonPath.source.kind, "git");
    }

    const explicitGitOnJson = buildCustomMarketplaceSourceInput({
      label: "Explicit Git JSON",
      url: "https://plugins.example.com/.claude-plugin/marketplace.json",
      kind: "git",
    });
    assert.equal(explicitGitOnJson.ok, true);
    if (explicitGitOnJson.ok) {
      assert.equal(explicitGitOnJson.source.kind, "git");
    }

    const explicitMarketplaceOnGit = buildCustomMarketplaceSourceInput({
      label: "Explicit Marketplace Git",
      url: "https://github.com/org/team-skills.git",
      kind: "marketplace",
    });
    assert.equal(explicitMarketplaceOnGit.ok, true);
    if (explicitMarketplaceOnGit.ok) {
      assert.equal(explicitMarketplaceOnGit.source.kind, "marketplace");
    }

    const validRefCases = [
      "https://github.com/org/skills.git#main",
      "https://github.com/org/skills.git#v1.2.3",
      "https://github.com/org/skills.git#feat/foo.json",
      "git@github.com:org/skills.git#feat/foo.json",
      "ssh://git@git.example.com/team/skills.git#release/2026.12",
    ];
    for (const url of validRefCases) {
      const result = buildCustomMarketplaceSourceInput({ label: "Pinned Repo", url });
      assert.equal(result.ok, true, `expected valid url for ${url}`);
      if (result.ok) {
        assert.equal(isSkillSourceInput(result.source), true);
        assert.equal(result.source.kind, "git");
        assert.equal(result.source.registry, url);
      }
    }

    const pureAsciiLabel = buildCustomMarketplaceSourceInput({
      label: "Company Skills",
      url: "https://github.com/org/company-skills.git",
    });
    assert.equal(pureAsciiLabel.ok, true);
    if (pureAsciiLabel.ok) {
      assert.equal(pureAsciiLabel.source.id, "custom-company-skills");
    }

    const mixedLabelA = buildCustomMarketplaceSourceInput({
      label: "内部技能 v1",
      url: "https://github.com/org/skills.git",
    });
    const mixedLabelB = buildCustomMarketplaceSourceInput({
      label: "外部技能 v1",
      url: "https://github.com/org/skills.git",
    });
    const mixedLabelADifferentUrl = buildCustomMarketplaceSourceInput({
      label: "内部技能 v1",
      url: "https://github.com/org/other-skills.git",
    });
    assert.equal(mixedLabelA.ok, true);
    assert.equal(mixedLabelB.ok, true);
    assert.equal(mixedLabelADifferentUrl.ok, true);
    if (mixedLabelA.ok && mixedLabelB.ok && mixedLabelADifferentUrl.ok) {
      assert.equal(isSkillSourceInput(mixedLabelA.source), true);
      assert.equal(isSkillSourceInput(mixedLabelB.source), true);
      assert.equal(isSkillSourceInput(mixedLabelADifferentUrl.source), true);
      assert.match(mixedLabelA.source.id, /^custom-v1-[0-9a-f]{6}$/);
      assert.match(mixedLabelB.source.id, /^custom-v1-[0-9a-f]{6}$/);
      assert.notEqual(mixedLabelA.source.id, mixedLabelB.source.id);
      assert.notEqual(mixedLabelA.source.id, mixedLabelADifferentUrl.source.id);
    }

    const longMixedLabel = buildCustomMarketplaceSourceInput({
      label: `内部 ${"a".repeat(140)}`,
      url: "https://github.com/org/long-mixed.git",
    });
    assert.equal(longMixedLabel.ok, true);
    if (longMixedLabel.ok) {
      assert.equal(isSkillSourceInput(longMixedLabel.source), true);
      assert.equal(longMixedLabel.source.label.length, 120);
      assert.isTrue(longMixedLabel.source.id.length <= 128);
      assert.match(longMixedLabel.source.id, /^custom-a+-[0-9a-f]{6}$/);
    }

    const longLabel = buildCustomMarketplaceSourceInput({
      label: "a".repeat(160),
      url: "https://github.com/org/long-label.git",
    });
    assert.equal(longLabel.ok, true);
    if (longLabel.ok) {
      assert.equal(isSkillSourceInput(longLabel.source), true);
      assert.equal(longLabel.source.label.length, 120);
      assert.isTrue(longLabel.source.id.length <= 128);
    }

    const sshUrlExplicitMarketplace = buildCustomMarketplaceSourceInput({
      label: "SSH Catalog",
      url: "ssh://git@git.example.com/team/catalog.git",
      kind: "marketplace",
    });
    assert.equal(sshUrlExplicitMarketplace.ok, true);
    if (sshUrlExplicitMarketplace.ok) {
      assert.equal(sshUrlExplicitMarketplace.source.kind, "marketplace");
    }

    assert.deepEqual(
      buildCustomMarketplaceSourceInput({ label: "   ", url: "https://github.com/org/repo" }),
      { ok: false, reason: "empty-label" },
    );
    assert.deepEqual(buildCustomMarketplaceSourceInput({ label: "Team", url: "   " }), {
      ok: false,
      reason: "empty-url",
    });

    const invalidUrls = [
      "file:///etc/passwd",
      "http://example.com/org/skills.git",
      "--upload-pack=evil",
      "-https://github.com/org/skills.git",
      "ext::sh -c evil",
      "https://github.com/org/ext::sh",
      "ssh://git@github.com/org/ext::sh",
      "http://[::1]:8080/skills/catalog.json",
      "data:application/json,{}",
      "javascript:alert(1)",
      "https://github.com/org/has space.git",
      "ssh://-oProxyCommand=evil@host/repo",
      "ssh://%2doProxyCommand=evil@host/repo",
      "git@github.com:../escape",
      "git@github.com:-repo/skills",
      "#main",
      "https://github.com/org/skills.git#",
      "https://github.com/org/skills.git#   ",
      "https://github.com/org/skills.git#--upload-pack=evil",
      "https://github.com/org/skills.git#../evil",
      "git@github.com:org/skills.git#../evil",
      "https://github.com/org/skills.git#main.lock",
      "https://github.com/org/skills.git#a~1",
      "https://github.com/org/skills.git#a@{0}",
      "https://github.com/org/skills.git#/leading",
      "https://github.com/org/skills.git#trailing/",
      "https://github.com/org/skills.git#trailing.",
      "https://github.com/org/skills.git#a^1",
      "https://github.com/org/skills.git#a:b",
      "https://github.com/org/skills.git#a?b",
      "https://github.com/org/skills.git#a*b",
      "https://github.com/org/skills.git#a[b",
      "https://github.com/org/skills.git#a\\b",
      `https://github.com/org/skills.git#${"a".repeat(256)}`,
      "not-a-url",
    ];
    for (const url of invalidUrls) {
      assert.deepEqual(
        buildCustomMarketplaceSourceInput({ label: "Bad Source", url }),
        { ok: false, reason: "invalid-url" },
        `expected invalid-url for ${url}`,
      );
    }
  });

  it("formatMarketplacePopularityCount formats compact counts cleanly across thresholds", () => {
    assert.equal(formatMarketplacePopularityCount(-5), "0");
    assert.equal(formatMarketplacePopularityCount(0), "0");
    assert.equal(formatMarketplacePopularityCount(Number.NaN), "0");
    assert.equal(formatMarketplacePopularityCount(Number.POSITIVE_INFINITY), "0");
    assert.equal(formatMarketplacePopularityCount(42), "42");
    assert.equal(formatMarketplacePopularityCount(999), "999");
    assert.equal(formatMarketplacePopularityCount(1_000), "1.0k");
    assert.equal(formatMarketplacePopularityCount(1_234), "1.2k");
    assert.equal(formatMarketplacePopularityCount(999_949), "999.9k");
    assert.equal(formatMarketplacePopularityCount(999_950), "1.0M");
    assert.equal(formatMarketplacePopularityCount(1_000_000), "1.0M");
    assert.equal(formatMarketplacePopularityCount(2_540_000), "2.5M");
    assert.equal(formatMarketplacePopularityCount(1_000_000_000), "1.0B");
  });
});

describe("createSkillAtoms marketplace commands and capability filtering", () => {
  it.effect(
    "gates all 4 marketplace commands with AuthProvidersManageScope and filters marketplaceEnvironmentIdsAtom without extra legacy RPCs",
    () =>
      Effect.gen(function* () {
        const rpcCalls: Array<{ readonly envId: EnvironmentId; readonly method: string }> = [];

        const catalogResult: MarketplaceCatalogResult = {
          sources: [
            {
              id: "skillhub",
              label: "Tencent SkillHub",
              kind: "skillhub",
              builtIn: true,
              enabled: true,
              defaultPropagation: "trusted-all",
              capabilities: { search: true, browse: true, evaluation: true, removable: false },
            },
          ],
        };
        const searchResult: MarketplaceSearchResult = {
          items: [],
          hasMore: false,
          warnings: [],
        };
        const previewResult: MarketplacePreview = {
          previewId: MarketplacePreviewId.make("prev-123"),
          sourceId: "skillhub",
          sourceKind: "skillhub",
          sourceLabel: "Tencent SkillHub",
          ref: {
            kind: "skillhub",
            sourceId: "skillhub",
            locator: "code-audit",
            requestedSkill: "code-audit",
          },
          declaredName: "code-audit",
          description: "Audit code for bugs",
          digest: SkillDigest.make("sha256-preview-1"),
          capabilities: {
            hasScripts: false,
            hasReferences: false,
            hasHooks: false,
            disableModelInvocation: false,
            userInvocable: true,
            nativeFeaturesRequired: [],
          },
          skillMdText: "# code-audit",
          skillMdTruncated: false,
          files: [
            {
              path: "SKILL.md",
              sizeBytes: 12,
              isScript: false,
              isReference: false,
              isSkillMd: true,
            },
          ],
          totalBytes: 12,
          defaultPropagation: "trusted-all",
          expiresAt: FIXED_TIME,
        };
        const installDef = makeDefinition({
          id: "code-audit",
          digest: "sha256-preview-1",
          source: previewResult.ref,
          propagation: { mode: "trusted-all" },
        });
        const installResult: MarketplaceInstallResult = {
          skillId: installDef.id,
          definition: installDef,
          installation: makeInstallation({
            skillId: installDef.id,
            environmentId: envCoreA,
            status: "installed",
            installedDigest: "sha256-preview-1",
          }),
          release: makeRelease(installDef.id, "sha256-preview-1"),
        };

        const makeSupervisor = (
          environmentId: EnvironmentId,
          permissions: ReadonlyArray<string>,
          capabilities: Partial<ExecutionEnvironmentCapabilities>,
        ) =>
          Effect.gen(function* () {
            const session = yield* SubscriptionRef.make(
              Option.some({
                transport: "noise",
                authSessionState: {
                  authenticated: true,
                  permissions,
                },
                initialConfig: Effect.succeed({
                  environment: {
                    environmentId,
                    capabilities: {
                      repositoryIdentity: true,
                      ...capabilities,
                    },
                  },
                }),
                client: {
                  [WS_METHODS.skillsMarketplaceCatalog]: () =>
                    Effect.sync(() => {
                      rpcCalls.push({
                        envId: environmentId,
                        method: WS_METHODS.skillsMarketplaceCatalog,
                      });
                      return catalogResult;
                    }),
                  [WS_METHODS.skillsMarketplaceSearch]: () =>
                    Effect.sync(() => {
                      rpcCalls.push({
                        envId: environmentId,
                        method: WS_METHODS.skillsMarketplaceSearch,
                      });
                      return searchResult;
                    }),
                  [WS_METHODS.skillsMarketplacePreview]: () =>
                    Effect.sync(() => {
                      rpcCalls.push({
                        envId: environmentId,
                        method: WS_METHODS.skillsMarketplacePreview,
                      });
                      return previewResult;
                    }),
                  [WS_METHODS.skillsMarketplaceInstall]: () =>
                    Effect.sync(() => {
                      rpcCalls.push({
                        envId: environmentId,
                        method: WS_METHODS.skillsMarketplaceInstall,
                      });
                      return installResult;
                    }),
                },
              } as unknown as RpcSession.RpcSession),
            );
            return EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: new PrimaryConnectionTarget({
                environmentId,
                label: environmentId,
                httpBaseUrl: "https://skills.example.test",
                wsBaseUrl: "wss://skills.example.test",
              }),
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network: "online",
                phase: "connected",
                attempt: 1,
                generation: 1,
              }),
              session,
              prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
                Option.some({ transport: "noise" } as unknown as PreparedConnection),
              ),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          });

        const supervisors = new Map([
          [
            envCoreA,
            yield* makeSupervisor(envCoreA, [AuthProvidersManageScope], {
              skillSync: true,
              skillMarketplace: true,
            }),
          ],
          [
            envReadOnly,
            yield* makeSupervisor(envReadOnly, [AuthOrchestrationReadScope], {
              skillSync: true,
              skillMarketplace: true,
            }),
          ],
          [
            envLegacy,
            yield* makeSupervisor(envLegacy, [AuthProvidersManageScope], {
              skillSync: true,
            }),
          ],
        ]);

        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          environmentId,
          effect,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          environmentId,
          stream,
        ) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const atomRegistry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );

        const connectedEnvIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([
          envCoreA,
          envReadOnly,
          envLegacy,
        ]);
        const skillAtoms = createSkillAtoms(runtime, {
          skillSyncEnvironmentIdsAtom: connectedEnvIdsAtom,
          connectedEnvironmentIdsAtom: connectedEnvIdsAtom,
        });

        // Verify capability filtering excludes legacy server with zero RPC calls.
        yield* AtomRegistry.mount(atomRegistry, skillAtoms.marketplaceEnvironmentIdsAtom);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(atomRegistry.get(skillAtoms.marketplaceEnvironmentIdsAtom), [
          envCoreA,
          envReadOnly,
        ]);
        assert.deepEqual(rpcCalls, []);

        // Verify required scopes and permissionAtom for authorized vs read-only tokens.
        assert.deepEqual(skillAtoms.marketplaceCatalog.requiredScopes({}), [
          AuthProvidersManageScope,
        ]);
        assert.deepEqual(skillAtoms.marketplaceSearch.requiredScopes({}), [
          AuthProvidersManageScope,
        ]);
        assert.deepEqual(skillAtoms.marketplacePreview.requiredScopes({ ref: previewResult.ref }), [
          AuthProvidersManageScope,
        ]);
        assert.deepEqual(
          skillAtoms.marketplaceInstall.requiredScopes({
            previewId: previewResult.previewId,
            expectedDigest: previewResult.digest,
            propagation: { mode: "trusted-all" },
            scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          }),
          [AuthProvidersManageScope],
        );

        const authorizedPermAtom = skillAtoms.marketplaceInstall.permissionAtom(envCoreA);
        const readOnlyPermAtom = skillAtoms.marketplaceInstall.permissionAtom(envReadOnly);
        yield* AtomRegistry.mount(atomRegistry, authorizedPermAtom);
        yield* AtomRegistry.mount(atomRegistry, readOnlyPermAtom);
        yield* Effect.promise(() => Promise.resolve());
        assert.equal(atomRegistry.get(authorizedPermAtom), true);
        assert.equal(atomRegistry.get(readOnlyPermAtom), false);

        // Read-only session MUST be rejected client-side for all 4 commands with zero RPC calls.
        const deniedCatalog = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplaceCatalog,
            { environmentId: envReadOnly, input: {} },
            { reportFailure: false },
          ),
        );
        const deniedSearch = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplaceSearch,
            { environmentId: envReadOnly, input: { query: "audit" } },
            { reportFailure: false },
          ),
        );
        const deniedPreview = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplacePreview,
            { environmentId: envReadOnly, input: { ref: previewResult.ref } },
            { reportFailure: false },
          ),
        );
        const deniedInstall = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplaceInstall,
            {
              environmentId: envReadOnly,
              input: {
                previewId: previewResult.previewId,
                expectedDigest: previewResult.digest,
                propagation: { mode: "trusted-all" },
                scope: { environments: { mode: "all" }, tags: { mode: "all" } },
              },
            },
            { reportFailure: false },
          ),
        );
        for (const denied of [deniedCatalog, deniedSearch, deniedPreview, deniedInstall]) {
          assert.equal(denied._tag, "Failure");
          if (denied._tag === "Failure") {
            const error = Option.getOrUndefined(Cause.findErrorOption(denied.cause));
            assert.equal(isEnvironmentAuthorizationError(error), true);
            if (isEnvironmentAuthorizationError(error)) {
              assert.equal(error.requiredPermission, AuthProvidersManageScope);
            }
          }
        }
        assert.deepEqual(rpcCalls, []);

        // Authorized session succeeds for all 4 commands and dispatches the expected RPCs.
        const okCatalog = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplaceCatalog,
            { environmentId: envCoreA, input: {} },
            { reportFailure: false },
          ),
        );
        const okSearch = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplaceSearch,
            { environmentId: envCoreA, input: { query: "audit" } },
            { reportFailure: false },
          ),
        );
        const okPreview = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplacePreview,
            { environmentId: envCoreA, input: { ref: previewResult.ref } },
            { reportFailure: false },
          ),
        );
        const okInstall = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.marketplaceInstall,
            {
              environmentId: envCoreA,
              input: {
                previewId: previewResult.previewId,
                expectedDigest: previewResult.digest,
                propagation: { mode: "trusted-all" },
                scope: { environments: { mode: "all" }, tags: { mode: "all" } },
              },
            },
            { reportFailure: false },
          ),
        );

        assert.equal(okCatalog._tag, "Success");
        assert.equal(okSearch._tag, "Success");
        assert.equal(okPreview._tag, "Success");
        assert.equal(okInstall._tag, "Success");
        if (okCatalog._tag === "Success") assert.deepEqual(okCatalog.value, catalogResult);
        if (okSearch._tag === "Success") assert.deepEqual(okSearch.value, searchResult);
        if (okPreview._tag === "Success") assert.deepEqual(okPreview.value, previewResult);
        if (okInstall._tag === "Success") assert.deepEqual(okInstall.value, installResult);
        assert.deepEqual(rpcCalls, [
          { envId: envCoreA, method: WS_METHODS.skillsMarketplaceCatalog },
          { envId: envCoreA, method: WS_METHODS.skillsMarketplaceSearch },
          { envId: envCoreA, method: WS_METHODS.skillsMarketplacePreview },
          { envId: envCoreA, method: WS_METHODS.skillsMarketplaceInstall },
        ]);
      }),
  );
});
