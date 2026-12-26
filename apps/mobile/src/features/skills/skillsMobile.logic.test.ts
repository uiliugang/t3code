import {
  buildTagScopeOptions,
  deriveMergedSkillsRegistry,
  normalizeCanonicalTagIds,
} from "@t3tools/client-runtime/state/skills";
import { resolveMarketplaceDefaultPropagation } from "@t3tools/client-runtime/state/skillsMarketplace";
import {
  EnvironmentId,
  IsoDateTime,
  SkillId,
  SkillManagerError,
  TagId,
  type MarketplaceSkillSummary,
  type SkillClock,
  type SkillDefinition,
  type SkillInstallation,
  type SkillPropagationPolicy,
  type SkillScope,
  type SkillSourceKind,
  type TagEntity,
} from "@t3tools/contracts";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import type { MessageResolver } from "../../i18n/messages";
import {
  buildDefaultCopySkillName,
  buildMobileSkillItems,
  classifyMobileSkillStatus,
  countAttentionSkills,
  createMobileSkillSelection,
  filterMobileSkillItems,
  formatMarketplaceByteSize,
  formatMarketplaceEvaluationScore,
  formatMarketplaceSourceLabel,
  formatMarketplaceVersionLabel,
  formatMobileScopeSummary,
  formatSkillSourceKindLabel,
  getCliExportBlockReason,
  hasEmptySelectedPropagation,
  isCliExportBlockedByTagScope,
  isMarketplaceCandidateChangedError,
  marketplaceItemKey,
  mergeEnvironmentChipOptions,
  mergeMarketplaceSearchPages,
  pickPreferredSkillEnvironmentId,
  propagationDraftEquals,
  resolveInitialMarketplacePropagationEnvironmentIds,
  resolveLocalOnlyOriginOptions,
  resolveMarketplaceTargetEnvironmentId,
  resolvePolicyUpdateEnvironmentId,
  resolvePreviewPackageDigest,
  resolveSelectedMobileSkillItem,
  scopeDraftEquals,
  selectLocalizedMarketplaceDescription,
  shortMarketplaceDigest,
  toSafeMarketplaceExternalUrl,
  validateCopySkillName,
} from "./skillsMobile.logic";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_LINUX = EnvironmentId.make("env-linux");
const ENV_OFFLINE = EnvironmentId.make("env-offline");
const NOW = IsoDateTime.make("2026-04-01T12:00:00.000Z");
const TAG_DCIM = TagId.make("tag-dcim");
const TAG_ALIAS = TagId.make("tag-dcim-old");
const TAG_NET = TagId.make("tag-net");
const TAG_OPS = TagId.make("tag-ops");

const makeClock = (physicalMs: number, environmentId: EnvironmentId = ENV_MAC): SkillClock => ({
  physicalMs,
  logical: 0,
  environmentId,
});

function makeDefinition(input: {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly locator?: string;
  readonly digest?: string;
  readonly propagation?: SkillPropagationPolicy;
  readonly scope?: SkillScope;
  readonly deleted?: IsoDateTime | null;
  readonly clockMs?: number;
  readonly envId?: EnvironmentId;
}): SkillDefinition {
  const clock = makeClock(input.clockMs ?? 100, input.envId ?? ENV_MAC);
  return {
    id: SkillId.make(input.id),
    createdAt: NOW,
    createdByEnvironmentId: input.envId ?? ENV_MAC,
    meta: {
      value: {
        name: input.name,
        description: input.description ?? "",
        source: {
          kind: "skills",
          sourceId: "community",
          locator: input.locator ?? `org/${input.name}`,
          requestedSkill: "",
        },
        policy: "automatic",
      },
      clock,
    },
    desiredRelease: {
      value: {
        digest: input.digest ?? `dig-${input.id}-1`,
        changeKind: "manual",
        updatedByEnvironmentId: input.envId ?? ENV_MAC,
      },
      clock,
    },
    propagation: {
      value: input.propagation ?? { mode: "trusted-all" },
      clock,
    },
    scope: {
      value: input.scope ?? {
        environments: { mode: "all" },
        tags: { mode: "all" },
      },
      clock,
    },
    deleted: {
      value: input.deleted ?? null,
      clock,
    },
  };
}

function makeInstallation(input: {
  readonly skillId: string;
  readonly environmentId: EnvironmentId;
  readonly status: SkillInstallation["status"];
  readonly installedDigest?: string | null;
  readonly availableUpstreamDigest?: string | null;
  readonly localVersions?: ReadonlyArray<string>;
  readonly cliExports?: SkillInstallation["cliExports"];
}): SkillInstallation {
  return {
    skillId: SkillId.make(input.skillId),
    environmentId: input.environmentId,
    installedDigest:
      input.installedDigest === undefined ? "dig-installed-1" : input.installedDigest,
    actualDigest: input.installedDigest === undefined ? "dig-installed-1" : input.installedDigest,
    availableUpstreamDigest: input.availableUpstreamDigest ?? null,
    status: input.status,
    failureReason: null,
    failureDetail: null,
    localVersions: input.localVersions ? [...input.localVersions] : [],
    cliExports: input.cliExports ? [...input.cliExports] : [],
    lastSyncedAt: NOW,
  };
}

function makeTag(input: {
  readonly id: TagId;
  readonly name: string;
  readonly mergedIntoTagId?: TagId | null;
}): TagEntity {
  return {
    id: input.id,
    name: input.name,
    normalizedName: input.name.toLowerCase(),
    color: "blue",
    sortOrder: 0,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_MAC,
    deletedAt: null,
    mergedIntoTagId: input.mergedIntoTagId ?? null,
  };
}

const tagRegistry = {
  tagsById: new Map<TagId, TagEntity>([
    [TAG_DCIM, makeTag({ id: TAG_DCIM, name: "DCIM" })],
    [TAG_ALIAS, makeTag({ id: TAG_ALIAS, name: "LegacyDCIM", mergedIntoTagId: TAG_DCIM })],
    [TAG_NET, makeTag({ id: TAG_NET, name: "Network" })],
    [TAG_OPS, makeTag({ id: TAG_OPS, name: "Ops" })],
  ]),
  activeTagsById: new Map<TagId, TagEntity>([
    [TAG_DCIM, makeTag({ id: TAG_DCIM, name: "DCIM" })],
    [TAG_NET, makeTag({ id: TAG_NET, name: "Network" })],
    [TAG_OPS, makeTag({ id: TAG_OPS, name: "Ops" })],
  ]),
};

const envLabels = new Map<EnvironmentId, string>([
  [ENV_MAC, "MacBook Pro"],
  [ENV_LINUX, "GM3Pro"],
  [ENV_OFFLINE, "Offline Box"],
]);

const resolveMessage = ((value: Parameters<MessageResolver>[0]) =>
  mSource(value)) as MessageResolver;

describe("skillsMobile.logic", () => {
  it("isolates local-only skills strictly by (originEnvironmentId, skillId) and ignores foreign spoofing", () => {
    const macLocal = makeDefinition({
      id: "sk-local",
      name: "local-helper",
      propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
      envId: ENV_MAC,
    });
    const linuxLocal = makeDefinition({
      id: "sk-local",
      name: "local-helper",
      propagation: { mode: "local-only", originEnvironmentId: ENV_LINUX },
      envId: ENV_LINUX,
    });
    const spoofedOnLinux = makeDefinition({
      id: "sk-spoofed",
      name: "spoofed-mac-skill",
      propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
      envId: ENV_LINUX,
    });

    const registry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [macLocal],
        installations: [
          makeInstallation({ skillId: "sk-local", environmentId: ENV_MAC, status: "installed" }),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [linuxLocal, spoofedOnLinux],
        installations: [
          makeInstallation({
            skillId: "sk-local",
            environmentId: ENV_LINUX,
            status: "local-modified",
          }),
        ],
        releases: [],
      },
    ]);

    const items = buildMobileSkillItems(registry);
    expect(items.map((item) => item.key)).toEqual([
      `local:${ENV_LINUX}:sk-local`,
      `local:${ENV_MAC}:sk-local`,
    ]);
    const macItem = items.find((item) => item.originEnvironmentId === ENV_MAC)!;
    const linuxItem = items.find((item) => item.originEnvironmentId === ENV_LINUX)!;
    expect(macItem.installations.size).toBe(1);
    expect(macItem.installations.has(ENV_MAC)).toBe(true);
    expect(classifyMobileSkillStatus(macItem)).toMatchObject({
      badge: "local-only",
      needsAttention: false,
    });
    expect(classifyMobileSkillStatus(linuxItem)).toMatchObject({
      badge: "local-modified",
      needsAttention: true,
      localModifiedCount: 1,
    });
  });

  it("keeps healthy shared skills silent and ranks anomalies by severity", () => {
    const healthyDef = makeDefinition({ id: "sk-healthy", name: "alpha-healthy" });
    const conflictDef = makeDefinition({ id: "sk-conflict", name: "beta-conflict" });
    const failedDef = makeDefinition({ id: "sk-failed", name: "gamma-failed" });
    const pendingDef = makeDefinition({ id: "sk-pending", name: "delta-pending" });
    const waitingDef = makeDefinition({ id: "sk-waiting", name: "epsilon-waiting" });

    const registry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [healthyDef, conflictDef, failedDef, pendingDef, waitingDef],
        installations: [
          makeInstallation({
            skillId: "sk-healthy",
            environmentId: ENV_MAC,
            status: "installed",
            cliExports: [
              {
                targetId: "directory:shared",
                directory: "~/.agents/skills",
                entryName: "alpha-healthy",
                exportedDigest: "dig-installed-1",
                status: "exported",
              },
            ],
          }),
          makeInstallation({
            skillId: "sk-conflict",
            environmentId: ENV_MAC,
            status: "local-modified",
          }),
          makeInstallation({
            skillId: "sk-failed",
            environmentId: ENV_MAC,
            status: "source-unreachable",
          }),
          makeInstallation({
            skillId: "sk-pending",
            environmentId: ENV_MAC,
            status: "pending-tags",
          }),
          makeInstallation({
            skillId: "sk-waiting",
            environmentId: ENV_MAC,
            status: "waiting-transfer",
            installedDigest: null,
          }),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [healthyDef, conflictDef],
        installations: [
          makeInstallation({
            skillId: "sk-healthy",
            environmentId: ENV_LINUX,
            status: "installed",
          }),
          makeInstallation({
            skillId: "sk-conflict",
            environmentId: ENV_LINUX,
            status: "version-conflict",
          }),
        ],
        releases: [],
      },
    ]);

    const items = buildMobileSkillItems(registry);
    const byId = new Map(items.map((item) => [item.skillId, item]));
    expect(classifyMobileSkillStatus(byId.get(SkillId.make("sk-healthy"))!)).toMatchObject({
      badge: null,
      needsAttention: false,
      hasCliExport: true,
    });
    expect(classifyMobileSkillStatus(byId.get(SkillId.make("sk-conflict"))!)).toMatchObject({
      badge: "version-conflict",
      needsAttention: true,
      conflictCount: 1,
      localModifiedCount: 1,
    });
    expect(classifyMobileSkillStatus(byId.get(SkillId.make("sk-failed"))!)).toMatchObject({
      badge: "failed",
      needsAttention: true,
      failedCount: 1,
    });
    expect(classifyMobileSkillStatus(byId.get(SkillId.make("sk-pending"))!)).toMatchObject({
      badge: "pending-tags",
      needsAttention: true,
      pendingTagsCount: 1,
    });
    expect(classifyMobileSkillStatus(byId.get(SkillId.make("sk-waiting"))!)).toMatchObject({
      badge: "waiting-transfer",
      needsAttention: true,
      waitingTransferCount: 1,
    });
    expect(countAttentionSkills(items)).toBe(4);
  });

  it("never falls back to an environment lacking an active definition or materialized package", () => {
    const macOnlyDef = makeDefinition({
      id: "sk-mac-meta",
      name: "mac-meta-skill",
      propagation: { mode: "selected-environments", environmentIds: [ENV_MAC] },
      clockMs: 200,
      envId: ENV_MAC,
    });
    const linuxTombstone = makeDefinition({
      id: "sk-mac-meta",
      name: "mac-meta-skill",
      deleted: NOW,
      clockMs: 50,
      envId: ENV_LINUX,
    });

    const registry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [macOnlyDef],
        installations: [
          makeInstallation({
            skillId: "sk-mac-meta",
            environmentId: ENV_MAC,
            status: "metadata-only",
            installedDigest: null,
            localVersions: [],
          }),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [linuxTombstone],
        installations: [],
        releases: [],
      },
    ]);

    const item = buildMobileSkillItems(registry)[0]!;
    const writableOnlyLinux = new Set<EnvironmentId>([ENV_LINUX]);

    // ENV_LINUX only holds a deleted tombstone, so policy target stays on ENV_MAC (not ENV_LINUX).
    const policyEnv = pickPreferredSkillEnvironmentId(item, [ENV_MAC, ENV_LINUX], {
      writableEnvironmentIds: writableOnlyLinux,
      definitionEnvironmentIds: item.definitionEnvironmentIds,
    });
    expect(policyEnv).toBe(ENV_MAC);
    expect(writableOnlyLinux.has(policyEnv!)).toBe(false);

    // Neither environment holds a materialized package -> preview returns null.
    const previewEnv = pickPreferredSkillEnvironmentId(item, [ENV_MAC, ENV_LINUX], {
      writableEnvironmentIds: writableOnlyLinux,
      definitionEnvironmentIds: item.definitionEnvironmentIds,
      requireMaterializedPackage: true,
    });
    expect(previewEnv).toBeNull();
  });

  it("prefers writable active holders and materialized localVersions for preview", () => {
    const sharedDef = makeDefinition({ id: "sk-shared", name: "shared-skill" });
    const registry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [sharedDef],
        installations: [
          makeInstallation({
            skillId: "sk-shared",
            environmentId: ENV_MAC,
            status: "metadata-only",
            installedDigest: null,
            localVersions: [],
          }),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [sharedDef],
        installations: [
          makeInstallation({
            skillId: "sk-shared",
            environmentId: ENV_LINUX,
            status: "not-in-scope",
            installedDigest: null,
            localVersions: ["dig-old-1"],
          }),
        ],
        releases: [],
      },
    ]);

    const item = buildMobileSkillItems(registry)[0]!;
    expect(
      pickPreferredSkillEnvironmentId(item, [ENV_MAC, ENV_LINUX], {
        writableEnvironmentIds: new Set([ENV_LINUX]),
        requireMaterializedPackage: true,
      }),
    ).toBe(ENV_LINUX);

    // Offline local-only origin never targets another connected environment.
    const localDef = makeDefinition({
      id: "sk-local-only",
      name: "local-only-skill",
      propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
    });
    const localRegistry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [localDef],
        installations: [
          makeInstallation({
            skillId: "sk-local-only",
            environmentId: ENV_MAC,
            status: "metadata-only",
            installedDigest: null,
            localVersions: [],
          }),
        ],
        releases: [],
      },
    ]);
    const localItem = buildMobileSkillItems(localRegistry)[0]!;
    expect(
      pickPreferredSkillEnvironmentId(localItem, [ENV_LINUX], {
        writableEnvironmentIds: new Set([ENV_LINUX]),
      }),
    ).toBeNull();
    expect(
      pickPreferredSkillEnvironmentId(localItem, [ENV_MAC, ENV_LINUX], {
        requireMaterializedPackage: true,
      }),
    ).toBeNull();
  });

  it("filters by search, environment, canonical merged tag, and attention flag", () => {
    const dcimDef = makeDefinition({
      id: "sk-dcim",
      name: "dcim-triage",
      description: "Rack alarm runbook",
      locator: "corp/dcim-skills",
      scope: {
        environments: { mode: "selected", ids: [ENV_MAC] },
        tags: { mode: "selected", ids: [TAG_ALIAS] },
      },
    });
    const localLinuxDef = makeDefinition({
      id: "sk-local",
      name: "linux-only-tool",
      propagation: { mode: "local-only", originEnvironmentId: ENV_LINUX },
      envId: ENV_LINUX,
    });

    const registry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [dcimDef],
        installations: [
          makeInstallation({
            skillId: "sk-dcim",
            environmentId: ENV_MAC,
            status: "version-conflict",
          }),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [localLinuxDef],
        installations: [
          makeInstallation({
            skillId: "sk-local",
            environmentId: ENV_LINUX,
            status: "installed",
          }),
        ],
        releases: [],
      },
    ]);

    const items = buildMobileSkillItems(registry);
    expect(
      filterMobileSkillItems(
        items,
        { search: "runbook", environmentId: null, tagId: null, onlyAttention: false },
        tagRegistry,
      ).map((item) => item.skillId),
    ).toEqual([SkillId.make("sk-dcim")]);

    expect(
      filterMobileSkillItems(
        items,
        { search: "", environmentId: null, tagId: TAG_DCIM, onlyAttention: false },
        tagRegistry,
      ).map((item) => item.skillId),
    ).toEqual([SkillId.make("sk-dcim")]);

    expect(
      filterMobileSkillItems(
        items,
        { search: "", environmentId: ENV_LINUX, tagId: null, onlyAttention: false },
        tagRegistry,
      ).map((item) => item.skillId),
    ).toEqual([SkillId.make("sk-local")]);

    expect(
      filterMobileSkillItems(
        items,
        { search: "", environmentId: null, tagId: null, onlyAttention: true },
        tagRegistry,
      ).map((item) => item.skillId),
    ).toEqual([SkillId.make("sk-dcim")]);
  });

  it("validates save-as-copy names, CLI export blocks, and offline propagation options", () => {
    expect(validateCopySkillName("")).toBe("empty");
    expect(validateCopySkillName("   ")).toBe("empty");
    expect(validateCopySkillName("../bad name")).toBe("invalid");
    expect(validateCopySkillName("-leading-dash")).toBe("invalid");
    expect(validateCopySkillName(".hidden")).toBe("invalid");
    expect(validateCopySkillName("a".repeat(129))).toBe("invalid");
    expect(validateCopySkillName("a")).toBeNull();
    expect(validateCopySkillName("a".repeat(128))).toBeNull();
    expect(validateCopySkillName("dcim-triage_v1.2")).toBeNull();
    expect(buildDefaultCopySkillName("  bad/name!! ")).toBe("bad-name-local");
    expect(buildDefaultCopySkillName("///")).toBe("skill-local");

    const tagScopedDef = makeDefinition({
      id: "sk-tagged",
      name: "tagged",
      scope: { environments: { mode: "all" }, tags: { mode: "selected", ids: [TAG_DCIM] } },
    });
    const globalDef = makeDefinition({ id: "sk-global", name: "global" });
    expect(isCliExportBlockedByTagScope(tagScopedDef)).toBe(true);
    expect(isCliExportBlockedByTagScope(globalDef)).toBe(false);
    expect(
      getCliExportBlockReason(
        tagScopedDef,
        makeInstallation({ skillId: "sk-tagged", environmentId: ENV_MAC, status: "installed" }),
      ),
    ).toBe("tag-scoped");
    expect(
      getCliExportBlockReason(
        globalDef,
        makeInstallation({ skillId: "sk-global", environmentId: ENV_MAC, status: "not-in-scope" }),
      ),
    ).toBe("not-in-scope");
    expect(
      getCliExportBlockReason(
        globalDef,
        makeInstallation({
          skillId: "sk-global",
          environmentId: ENV_MAC,
          status: "metadata-only",
          installedDigest: null,
        }),
      ),
    ).toBe("metadata-only");
    expect(
      getCliExportBlockReason(
        globalDef,
        makeInstallation({ skillId: "sk-global", environmentId: ENV_MAC, status: "installed" }),
      ),
    ).toBeNull();

    expect(hasEmptySelectedPropagation("selected-environments", [])).toBe(true);
    expect(hasEmptySelectedPropagation("selected-environments", [ENV_MAC])).toBe(false);
    expect(hasEmptySelectedPropagation("trusted-all", [])).toBe(false);

    const chipOptions = mergeEnvironmentChipOptions(
      [{ environmentId: ENV_MAC, label: "MacBook Pro", connected: true }],
      [ENV_MAC, ENV_OFFLINE],
      envLabels,
    );
    expect(chipOptions).toEqual([
      { environmentId: ENV_MAC, label: "MacBook Pro", offline: false },
      { environmentId: ENV_OFFLINE, label: "Offline Box", offline: true },
    ]);

    expect(
      propagationDraftEquals(
        { mode: "selected-environments", environmentIds: [ENV_MAC, ENV_LINUX] },
        "selected-environments",
        [ENV_LINUX, ENV_MAC],
        ENV_MAC,
      ),
    ).toBe(true);
    expect(
      scopeDraftEquals(
        {
          environments: { mode: "selected", ids: [ENV_MAC] },
          tags: { mode: "selected", ids: [TAG_DCIM, TAG_NET] },
        },
        "selected",
        [ENV_MAC],
        "selected",
        [TAG_NET, TAG_DCIM],
      ),
    ).toBe(true);
  });

  it("formats concise scope summaries with canonical tag names and overflow", () => {
    const multiTagDef = makeDefinition({
      id: "sk-multi",
      name: "multi-tag",
      scope: {
        environments: { mode: "selected", ids: [ENV_MAC, ENV_LINUX] },
        tags: { mode: "selected", ids: [TAG_ALIAS, TAG_NET, TAG_OPS] },
      },
    });
    const registry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [multiTagDef],
        installations: [],
        releases: [],
      },
    ]);
    const item = buildMobileSkillItems(registry)[0]!;
    expect(
      formatMobileScopeSummary(item, {
        environmentLabels: envLabels,
        tagRegistry,
        resolve: resolveMessage,
      }),
    ).toBe("2 environments · #DCIM #Network +1");
  });

  it("resolves preview package digest from installedDigest, matching desiredDigest in localVersions, or latest local version", () => {
    expect(resolvePreviewPackageDigest(undefined, "dig-desired")).toBe("dig-desired");

    expect(
      resolvePreviewPackageDigest(
        makeInstallation({
          skillId: "sk-1",
          environmentId: ENV_MAC,
          status: "installed",
          installedDigest: "dig-installed",
          localVersions: ["dig-old", "dig-desired"],
        }),
        "dig-desired",
      ),
    ).toBe("dig-installed");

    expect(
      resolvePreviewPackageDigest(
        makeInstallation({
          skillId: "sk-1",
          environmentId: ENV_MAC,
          status: "not-in-scope",
          installedDigest: null,
          localVersions: ["dig-old-1", "dig-desired", "dig-newer"],
        }),
        "dig-desired",
      ),
    ).toBe("dig-desired");

    expect(
      resolvePreviewPackageDigest(
        makeInstallation({
          skillId: "sk-1",
          environmentId: ENV_MAC,
          status: "not-in-scope",
          installedDigest: null,
          localVersions: ["dig-old-1", "dig-old-2"],
        }),
        "dig-desired",
      ),
    ).toBe("dig-old-2");

    expect(
      resolvePreviewPackageDigest(
        makeInstallation({
          skillId: "sk-1",
          environmentId: ENV_MAC,
          status: "metadata-only",
          installedDigest: null,
          localVersions: [],
        }),
        "dig-desired",
      ),
    ).toBe("dig-desired");
  });

  it("follows selected skill across local-only and shared key transitions without jumping to foreign hosts", () => {
    const macLocalDef = makeDefinition({
      id: "sk-toggle",
      name: "toggle-skill",
      propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
      envId: ENV_MAC,
    });
    const linuxLocalDef = makeDefinition({
      id: "sk-toggle",
      name: "toggle-skill",
      propagation: { mode: "local-only", originEnvironmentId: ENV_LINUX },
      envId: ENV_LINUX,
    });
    const sharedDef = makeDefinition({
      id: "sk-toggle",
      name: "toggle-skill",
      propagation: { mode: "trusted-all" },
      envId: ENV_MAC,
    });

    const initialLocalItems = buildMobileSkillItems(
      deriveMergedSkillsRegistry([
        { environmentId: ENV_MAC, definitions: [macLocalDef], installations: [], releases: [] },
        { environmentId: ENV_LINUX, definitions: [linuxLocalDef], installations: [], releases: [] },
      ]),
    );
    const macLocalItem = initialLocalItems.find((item) => item.originEnvironmentId === ENV_MAC)!;
    const localSelection = createMobileSkillSelection(macLocalItem);

    // Promoted from local-only to shared -> smoothly follows shared item instead of foreign local-only.
    const promotedItems = buildMobileSkillItems(
      deriveMergedSkillsRegistry([
        { environmentId: ENV_MAC, definitions: [sharedDef], installations: [], releases: [] },
        { environmentId: ENV_LINUX, definitions: [linuxLocalDef], installations: [], releases: [] },
      ]),
    );
    const promotedMatch = resolveSelectedMobileSkillItem(promotedItems, localSelection);
    expect(promotedMatch?.key).toBe("shared:sk-toggle");

    // Deleted on origin host -> does not jump to another host's local-only item with the same skillId.
    const foreignOnlyItems = buildMobileSkillItems(
      deriveMergedSkillsRegistry([
        { environmentId: ENV_LINUX, definitions: [linuxLocalDef], installations: [], releases: [] },
      ]),
    );
    expect(resolveSelectedMobileSkillItem(foreignOnlyItems, localSelection)).toBeNull();

    // Demoted from shared to local-only -> follows matching environment held by the shared item.
    const sharedSelection = createMobileSkillSelection(promotedMatch!);
    const demotedItems = buildMobileSkillItems(
      deriveMergedSkillsRegistry([
        { environmentId: ENV_MAC, definitions: [macLocalDef], installations: [], releases: [] },
        { environmentId: ENV_LINUX, definitions: [linuxLocalDef], installations: [], releases: [] },
      ]),
    );
    expect(resolveSelectedMobileSkillItem(demotedItems, sharedSelection)?.key).toBe(
      `local:${ENV_MAC}:sk-toggle`,
    );

    // Genuinely removed skill -> returns null so UI clears selection safely.
    expect(resolveSelectedMobileSkillItem([], sharedSelection)).toBeNull();
  });

  it("normalizes and deduplicates merged alias tags in tag scope options and draft equality", () => {
    const unknownTag = TagId.make("tag-orphan");
    expect(normalizeCanonicalTagIds([TAG_ALIAS, TAG_DCIM, TAG_NET], tagRegistry)).toEqual([
      TAG_DCIM,
      TAG_NET,
    ]);

    const options = buildTagScopeOptions(
      {
        tags: Array.from(tagRegistry.activeTagsById.values()),
        ...tagRegistry,
      },
      [TAG_ALIAS, TAG_DCIM, unknownTag],
    );
    expect(options).toEqual([
      { id: TAG_DCIM, label: "#DCIM" },
      { id: TAG_NET, label: "#Network" },
      { id: TAG_OPS, label: "#Ops" },
      { id: unknownTag, label: "#tag-orphan" },
    ]);

    expect(
      scopeDraftEquals(
        {
          environments: { mode: "all" },
          tags: { mode: "selected", ids: [TAG_ALIAS] },
        },
        "all",
        [],
        "selected",
        [TAG_DCIM],
        tagRegistry,
      ),
    ).toBe(true);
  });

  it("m4: builds local-only origin chip options with offline state and routes policy save to writable holder", () => {
    const sharedDef = makeDefinition({
      id: "sk-shared-local-only",
      name: "shared-to-local",
      propagation: { mode: "selected-environments", environmentIds: [ENV_MAC, ENV_OFFLINE] },
    });
    const registry = deriveMergedSkillsRegistry([
      {
        environmentId: ENV_MAC,
        definitions: [sharedDef],
        installations: [
          makeInstallation({
            skillId: "sk-shared-local-only",
            environmentId: ENV_MAC,
            status: "installed",
          }),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [sharedDef],
        installations: [
          makeInstallation({
            skillId: "sk-shared-local-only",
            environmentId: ENV_LINUX,
            status: "installed",
          }),
        ],
        releases: [],
      },
    ]);
    const item = buildMobileSkillItems(registry)[0]!;
    const connected = [
      { environmentId: ENV_MAC, label: "MacBook Pro", connected: true },
      { environmentId: ENV_LINUX, label: "GM3Pro", connected: true },
    ];

    expect(resolveLocalOnlyOriginOptions(item, connected, ENV_MAC, envLabels)).toEqual([
      { environmentId: ENV_MAC, label: "MacBook Pro", offline: false },
      { environmentId: ENV_LINUX, label: "GM3Pro", offline: false },
      { environmentId: ENV_OFFLINE, label: "Offline Box", offline: true },
    ]);

    // Online writable origin holding the skill receives the update directly.
    expect(
      resolvePolicyUpdateEnvironmentId({
        item,
        propagationMode: "local-only",
        localOnlyOriginEnvId: ENV_LINUX,
        primaryActionEnvId: ENV_MAC,
        connectedEnvironments: connected,
        writablePolicyEnvIds: new Set([ENV_MAC, ENV_LINUX]),
      }),
    ).toBe(ENV_LINUX);

    // Offline, read-only, or non-holding origin never falls back to another host.
    expect(
      resolvePolicyUpdateEnvironmentId({
        item,
        propagationMode: "local-only",
        localOnlyOriginEnvId: ENV_OFFLINE,
        primaryActionEnvId: ENV_MAC,
        connectedEnvironments: connected,
        writablePolicyEnvIds: new Set([ENV_MAC, ENV_LINUX, ENV_OFFLINE]),
      }),
    ).toBeNull();
    expect(
      resolvePolicyUpdateEnvironmentId({
        item,
        propagationMode: "local-only",
        localOnlyOriginEnvId: ENV_LINUX,
        primaryActionEnvId: ENV_MAC,
        connectedEnvironments: connected,
        writablePolicyEnvIds: new Set([ENV_MAC]),
      }),
    ).toBeNull();

    // Non-local-only modes always keep primaryActionEnvId.
    expect(
      resolvePolicyUpdateEnvironmentId({
        item,
        propagationMode: "trusted-all",
        localOnlyOriginEnvId: ENV_LINUX,
        primaryActionEnvId: ENV_MAC,
        connectedEnvironments: connected,
        writablePolicyEnvIds: new Set([ENV_MAC, ENV_LINUX]),
      }),
    ).toBe(ENV_MAC);
  });

  it("resolves marketplace target environment by explicit selection, preferred permitted env, and permission fallback", () => {
    expect(
      resolveMarketplaceTargetEnvironmentId({
        marketplaceEnvironments: [],
        preferredEnvironmentId: ENV_MAC,
      }),
    ).toBeNull();

    const envs = [
      { environmentId: ENV_MAC, label: "MacBook Pro", canUseMarketplace: false },
      { environmentId: ENV_LINUX, label: "GM3Pro", canUseMarketplace: true },
    ];

    // Prefers permitted environment when preferred env lacks permission.
    expect(
      resolveMarketplaceTargetEnvironmentId({
        marketplaceEnvironments: envs,
        preferredEnvironmentId: ENV_MAC,
      }),
    ).toBe(ENV_LINUX);

    // Honors explicit user selection even when that environment lacks permission.
    expect(
      resolveMarketplaceTargetEnvironmentId({
        marketplaceEnvironments: envs,
        selectedEnvironmentId: ENV_MAC,
        preferredEnvironmentId: ENV_LINUX,
      }),
    ).toBe(ENV_MAC);

    // Honors preferred environment when it has permission.
    expect(
      resolveMarketplaceTargetEnvironmentId({
        marketplaceEnvironments: [
          { environmentId: ENV_MAC, label: "MacBook Pro", canUseMarketplace: true },
          { environmentId: ENV_LINUX, label: "GM3Pro", canUseMarketplace: true },
        ],
        preferredEnvironmentId: ENV_LINUX,
      }),
    ).toBe(ENV_LINUX);

    // Falls back to preferred or first env when none has permission so Notice can render.
    expect(
      resolveMarketplaceTargetEnvironmentId({
        marketplaceEnvironments: [
          { environmentId: ENV_MAC, label: "MacBook Pro", canUseMarketplace: false },
          { environmentId: ENV_LINUX, label: "GM3Pro", canUseMarketplace: false },
        ],
        preferredEnvironmentId: ENV_LINUX,
      }),
    ).toBe(ENV_LINUX);
  });

  it("selects localized marketplace description preferring zh for Chinese locales and en otherwise", () => {
    const dual = { description: "English summary", descriptionZh: "中文简介" };
    expect(selectLocalizedMarketplaceDescription(dual, "zh")).toBe("中文简介");
    expect(selectLocalizedMarketplaceDescription(dual, "zh-CN")).toBe("中文简介");
    expect(selectLocalizedMarketplaceDescription(dual, "en")).toBe("English summary");
    expect(selectLocalizedMarketplaceDescription(dual, "en-US")).toBe("English summary");

    expect(
      selectLocalizedMarketplaceDescription(
        { description: "Only English", descriptionZh: "  " },
        "zh",
      ),
    ).toBe("Only English");
    expect(
      selectLocalizedMarketplaceDescription({ description: "", descriptionZh: "仅有中文" }, "en"),
    ).toBe("仅有中文");
    expect(selectLocalizedMarketplaceDescription({}, "zh")).toBe("");
  });

  it("merges and deduplicates paginated marketplace search results by stable item key", () => {
    const makeSummary = (input: {
      readonly sourceId: string;
      readonly slug: string;
      readonly locator: string;
      readonly requestedSkill?: string;
      readonly kind?: MarketplaceSkillSummary["sourceKind"];
    }): MarketplaceSkillSummary => ({
      sourceId: input.sourceId,
      sourceKind: input.kind ?? "skillhub",
      sourceLabel: input.sourceId,
      ref: {
        kind: input.kind ?? "skillhub",
        sourceId: input.sourceId,
        locator: input.locator,
        requestedSkill: input.requestedSkill ?? "",
      },
      slug: input.slug,
      name: input.slug,
      description: `desc ${input.slug}`,
      defaultPropagation: "trusted-all",
    });

    const alpha = makeSummary({ sourceId: "skillhub", slug: "alpha", locator: "alpha" });
    const beta = makeSummary({ sourceId: "skillhub", slug: "beta", locator: "beta" });
    const alphaDup = makeSummary({ sourceId: "skillhub", slug: "alpha", locator: "alpha" });
    const alphaOtherSource = makeSummary({
      sourceId: "clawhub",
      slug: "alpha",
      locator: "alpha",
      kind: "clawhub",
    });
    const gitSubskill = makeSummary({
      sourceId: "custom-team",
      slug: "alpha",
      locator: "https://github.com/org/skills.git",
      requestedSkill: "sub-a",
      kind: "git",
    });

    expect(marketplaceItemKey(gitSubskill)).toBe(
      "custom-team:git:https://github.com/org/skills.git:sub-a:alpha",
    );

    const page1 = mergeMarketplaceSearchPages([], [alpha, beta, alphaDup]);
    expect(page1.map(marketplaceItemKey)).toEqual([
      marketplaceItemKey(alpha),
      marketplaceItemKey(beta),
    ]);

    const merged = mergeMarketplaceSearchPages(page1, [
      alphaDup,
      alphaOtherSource,
      gitSubskill,
      alphaOtherSource,
    ]);
    expect(merged.map(marketplaceItemKey)).toEqual([
      marketplaceItemKey(alpha),
      marketplaceItemKey(beta),
      marketplaceItemKey(alphaOtherSource),
      marketplaceItemKey(gitSubskill),
    ]);

    // No new items returns original array reference.
    expect(mergeMarketplaceSearchPages(merged, [alphaDup])).toBe(merged);
  });

  it("initializes marketplace propagation environments with least privilege for local-only sources and all connected environments for public sources", () => {
    const connected = [
      { environmentId: ENV_MAC, label: "MacBook Pro", connected: true },
      { environmentId: ENV_LINUX, label: "GM3Pro", connected: true },
    ];

    // Private/custom sources default to local-only -> preselect only the target environment.
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        resolveMarketplaceDefaultPropagation("git", ENV_MAC),
        ENV_MAC,
        connected,
      ),
    ).toEqual([ENV_MAC]);
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        resolveMarketplaceDefaultPropagation("marketplace", ENV_LINUX),
        ENV_LINUX,
        connected,
      ),
    ).toEqual([ENV_LINUX]);
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        resolveMarketplaceDefaultPropagation("mtskills", ENV_MAC),
        ENV_MAC,
        connected,
      ),
    ).toEqual([ENV_MAC]);

    // Public sources default to trusted-all -> preselect all connected environments, ensuring target env is included.
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        resolveMarketplaceDefaultPropagation("skillhub", ENV_MAC),
        ENV_MAC,
        connected,
      ),
    ).toEqual([ENV_MAC, ENV_LINUX]);
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        resolveMarketplaceDefaultPropagation("skills", ENV_MAC),
        ENV_MAC,
        [{ environmentId: ENV_LINUX, label: "GM3Pro", connected: true }],
      ),
    ).toEqual([ENV_MAC, ENV_LINUX]);
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        resolveMarketplaceDefaultPropagation("clawhub", ENV_MAC),
        ENV_MAC,
        [],
      ),
    ).toEqual([ENV_MAC]);
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        resolveMarketplaceDefaultPropagation("skillhub", ENV_MAC),
        ENV_MAC,
        [
          { environmentId: ENV_MAC, label: "MacBook Pro", connected: true },
          { environmentId: ENV_MAC, label: "MacBook Pro", connected: true },
          { environmentId: ENV_LINUX, label: "GM3Pro", connected: true },
        ],
      ),
    ).toEqual([ENV_MAC, ENV_LINUX]);

    // Explicit selected-environments preserves its list (or falls back to target environment if empty).
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        { mode: "selected-environments", environmentIds: [ENV_LINUX, ENV_LINUX] },
        ENV_MAC,
        connected,
      ),
    ).toEqual([ENV_LINUX]);
    expect(
      resolveInitialMarketplacePropagationEnvironmentIds(
        { mode: "selected-environments", environmentIds: [] },
        ENV_MAC,
        connected,
      ),
    ).toEqual([ENV_MAC]);
  });

  it("validates external marketplace URLs allowing only http and https", () => {
    expect(toSafeMarketplaceExternalUrl("https://skills.sh/org/demo")).toBe(
      "https://skills.sh/org/demo",
    );
    expect(toSafeMarketplaceExternalUrl("  http://localhost:8080/skill  ")).toBe(
      "http://localhost:8080/skill",
    );
    expect(toSafeMarketplaceExternalUrl("https:///")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("http:///")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("https://skills.sh/org\ndemo")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("https://skills.sh/org\rdemo")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("https://skills.sh/org\u0000demo")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("https://skills.sh/org\tdemo")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("https://skills.sh/org\u007fdemo")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("javascript:alert(1)")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("file:///etc/passwd")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("ftp://example.com/skill.zip")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("not a url")).toBeNull();
    expect(toSafeMarketplaceExternalUrl("")).toBeNull();
    expect(toSafeMarketplaceExternalUrl(undefined)).toBeNull();
  });

  it("detects candidate-changed failures from SkillManagerError, nested causes, and fallback text", () => {
    const tagged = new SkillManagerError({
      operation: "marketplaceInstall",
      reason: "candidate-changed",
    });
    expect(isMarketplaceCandidateChangedError(tagged)).toBe(true);

    const plainObject = { _tag: "SkillManagerError", reason: "candidate-changed" };
    expect(isMarketplaceCandidateChangedError(plainObject)).toBe(true);

    const wrapped = { cause: plainObject };
    expect(isMarketplaceCandidateChangedError(wrapped)).toBe(true);

    expect(
      isMarketplaceCandidateChangedError(
        new Error("The reviewed content has changed. Refresh and review it again."),
      ),
    ).toBe(true);
    expect(
      isMarketplaceCandidateChangedError(null, "Expected skill digest does not match preview"),
    ).toBe(true);

    const networkErr = new SkillManagerError({
      operation: "marketplaceInstall",
      reason: "network",
    });
    expect(isMarketplaceCandidateChangedError(networkErr, "Network error")).toBe(false);
  });

  it("maps all 7 SkillSourceKind values and marketplace formatting helpers", () => {
    const allKinds: ReadonlyArray<SkillSourceKind> = [
      "local",
      "skills",
      "mtskills",
      "skillhub",
      "clawhub",
      "marketplace",
      "git",
    ];
    expect(allKinds.map((kind) => formatSkillSourceKindLabel(kind, resolveMessage))).toEqual([
      "Local directory",
      "Vercel skills",
      "Meituan mtskills",
      "Tencent SkillHub",
      "ClawHub",
      "Marketplace catalog",
      "Git repository",
    ]);

    expect(
      formatMarketplaceSourceLabel(
        { kind: "skillhub", label: "skillhub", builtIn: true },
        resolveMessage,
      ),
    ).toBe("Tencent SkillHub");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "mtskills", label: "Meituan Skills", builtIn: true },
        resolveMessage,
      ),
    ).toBe("Meituan mtskills");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "mtskills", label: "mtskills", builtIn: true },
        resolveMessage,
      ),
    ).toBe("Meituan mtskills");
    expect(
      formatMarketplaceSourceLabel({ kind: "mtskills", label: "", builtIn: true }, resolveMessage),
    ).toBe("Meituan mtskills");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "mtskills", label: "Internal Team mtskills", builtIn: false },
        resolveMessage,
      ),
    ).toBe("Internal Team mtskills");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "mtskills", label: "Custom Enterprise Catalog", builtIn: true },
        resolveMessage,
      ),
    ).toBe("Custom Enterprise Catalog");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "mtskills", label: "mtskills", builtIn: false },
        resolveMessage,
      ),
    ).toBe("mtskills");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "skills", label: "skills", builtIn: true },
        resolveMessage,
      ),
    ).toBe("skills.sh");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "clawhub", label: "clawhub", builtIn: true },
        resolveMessage,
      ),
    ).toBe("ClawHub");
    expect(
      formatMarketplaceSourceLabel(
        { kind: "git", label: "Team Skills", builtIn: false },
        resolveMessage,
      ),
    ).toBe("Team Skills");

    expect(shortMarketplaceDigest("abcdef0123456789")).toBe("abcdef012345");
    expect(shortMarketplaceDigest(null)).toBe("-");
    expect(formatMarketplaceByteSize(0)).toBe("0 B");
    expect(formatMarketplaceByteSize(512)).toBe("512 B");
    expect(formatMarketplaceByteSize(2048)).toBe("2.0 KB");
    expect(formatMarketplaceByteSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatMarketplaceVersionLabel("1.2.3")).toBe("v1.2.3");
    expect(formatMarketplaceVersionLabel("v2.0.0")).toBe("v2.0.0");
    expect(formatMarketplaceVersionLabel("  ")).toBeNull();
    expect(formatMarketplaceEvaluationScore(4.8)).toBe("4.8 / 5");
    expect(formatMarketplaceEvaluationScore(5)).toBe("5 / 5");
    expect(formatMarketplaceEvaluationScore(92)).toBe("92");
  });
});
