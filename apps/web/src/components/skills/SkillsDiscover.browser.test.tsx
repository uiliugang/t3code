import "../../index.css";

import {
  deriveMergedSkillsRegistry,
  type SkillSyncBridgeStatus,
} from "@t3tools/client-runtime/state/skills";
import { deriveMergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MarketplacePreviewId,
  SkillId,
  SkillManagerError,
  TagId,
  type MarketplaceCatalogResult,
  type MarketplaceInstallInput,
  type MarketplaceInstallResult,
  type MarketplacePreview,
  type MarketplacePreviewInput,
  type MarketplaceSearchInput,
  type MarketplaceSearchResult,
  type MarketplaceSkillSummary,
  type MarketplaceSourceDescriptor,
  type SkillDefinition,
  type SkillInstallation,
  type SkillMutation,
  type SkillRelease,
  type SkillSyncedState,
  type TagEntity,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { SIDEBAR_PREFERENCES_KEY } from "../sidebar/sidebarPreferences";
import { SidebarProvider } from "../ui/sidebar";
import { SkillsPage } from "./SkillsPage";
import type { SkillsWorkbenchOverrides } from "./skillsWorkbenchOverrides";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_LINUX = EnvironmentId.make("env-linux");
const TAG_BACKEND = TagId.make("tag-backend");
const NOW = IsoDateTime.make("2026-12-26T00:00:00.000Z");
const EXPIRES = IsoDateTime.make("2026-12-26T00:10:00.000Z");

function makeClock(physicalMs: number, environmentId = ENV_MAC) {
  return { physicalMs, logical: 0, environmentId };
}

function makeInstalledDefinition(input: {
  readonly id: SkillId;
  readonly name: string;
  readonly digest: string;
  readonly sourceId: string;
  readonly locator: string;
  readonly requestedSkill: string;
}): SkillDefinition {
  const clock = makeClock(1_000);
  return {
    id: input.id,
    createdAt: NOW,
    createdByEnvironmentId: ENV_MAC,
    meta: {
      clock,
      value: {
        name: input.name,
        description: `${input.name} description`,
        source: {
          kind: "skillhub",
          sourceId: input.sourceId,
          locator: input.locator,
          requestedSkill: input.requestedSkill,
        },
        policy: "notify",
      },
    },
    desiredRelease: {
      clock,
      value: {
        digest: input.digest,
        changeKind: "manual",
        updatedByEnvironmentId: ENV_MAC,
      },
    },
    propagation: { clock, value: { mode: "trusted-all" } },
    scope: {
      clock,
      value: {
        environments: { mode: "all" },
        tags: { mode: "all" },
      },
    },
    deleted: { clock, value: null },
  };
}

function makeInstallation(
  skillId: SkillId,
  environmentId: EnvironmentId,
  digest: string,
): SkillInstallation {
  return {
    skillId,
    environmentId,
    installedDigest: digest,
    actualDigest: digest,
    availableUpstreamDigest: null,
    status: "installed",
    failureReason: null,
    failureDetail: null,
    localVersions: [digest],
    cliExports: [],
    lastSyncedAt: NOW,
  };
}

function makeRelease(skillId: SkillId, declaredName: string, digest: string): SkillRelease {
  return {
    skillId,
    digest,
    createdAt: NOW,
    declaredName,
    description: `${declaredName} description`,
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

const DEFAULT_SOURCES: ReadonlyArray<MarketplaceSourceDescriptor> = [
  {
    id: "skillhub",
    label: "Tencent SkillHub",
    kind: "skillhub",
    builtIn: true,
    enabled: true,
    defaultPropagation: "trusted-all",
    locator: "https://api.skillhub.cn",
    capabilities: {
      search: true,
      browse: true,
      evaluation: true,
      removable: false,
    },
  },
  {
    id: "skills-sh",
    label: "skills.sh",
    kind: "skills",
    builtIn: true,
    enabled: true,
    defaultPropagation: "trusted-all",
    locator: "https://skills.sh",
    capabilities: {
      search: true,
      browse: true,
      evaluation: false,
      removable: false,
    },
  },
  {
    id: "clawhub",
    label: "ClawHub",
    kind: "clawhub",
    builtIn: true,
    enabled: true,
    defaultPropagation: "trusted-all",
    locator: "https://clawhub.ai",
    capabilities: {
      search: true,
      browse: true,
      evaluation: true,
      removable: false,
    },
  },
  {
    id: "custom-team",
    label: "Team Internal",
    kind: "git",
    builtIn: false,
    enabled: true,
    defaultPropagation: "local-only",
    locator: "https://git.example.com/team/skills.git",
    capabilities: {
      search: true,
      browse: true,
      evaluation: false,
      removable: true,
    },
  },
];

const SKILLHUB_DEPLOY_SUMMARY: MarketplaceSkillSummary = {
  sourceId: "skillhub",
  sourceKind: "skillhub",
  sourceLabel: "Tencent SkillHub",
  ref: {
    kind: "skillhub",
    sourceId: "skillhub",
    locator: "tencent/deploy-audit",
    requestedSkill: "deploy-audit",
    registry: "https://api.skillhub.cn",
  },
  slug: "deploy-audit",
  name: "deploy-audit",
  description: "Automated deployment preflight and rollout guardrails",
  descriptionZh: "自动化发布前检查与回滚护栏",
  author: "tencent",
  version: "1.4.0",
  verified: true,
  popularity: { downloads: 12400, stars: 320 },
  homepageUrl: "https://skillhub.cn/skills/deploy-audit",
  defaultPropagation: "trusted-all",
};

const SKILLHUB_INSTALLED_SUMMARY: MarketplaceSkillSummary = {
  sourceId: "skillhub",
  sourceKind: "skillhub",
  sourceLabel: "Tencent SkillHub",
  ref: {
    kind: "skillhub",
    sourceId: "skillhub",
    locator: "tencent/go-reviewer",
    requestedSkill: "go-reviewer",
    registry: "https://api.skillhub.cn",
  },
  slug: "go-reviewer",
  name: "go-reviewer",
  description: "Strict Go backend reviewer",
  version: "2.0.1",
  verified: true,
  popularity: { downloads: 5600 },
  defaultPropagation: "trusted-all",
};

const CUSTOM_PRIVATE_SUMMARY: MarketplaceSkillSummary = {
  sourceId: "custom-team",
  sourceKind: "git",
  sourceLabel: "Team Internal",
  ref: {
    kind: "git",
    sourceId: "custom-team",
    locator: "https://git.example.com/team/skills.git",
    requestedSkill: "internal-runbook",
    registry: "https://git.example.com/team/skills.git",
  },
  slug: "internal-runbook",
  name: "internal-runbook",
  description: "Internal cluster operations runbook",
  version: "0.3.0",
  verified: false,
  defaultPropagation: "local-only",
};

const SKILLHUB_DEPLOY_PREVIEW: MarketplacePreview = {
  previewId: MarketplacePreviewId.make("prev-deploy-1"),
  sourceId: "skillhub",
  sourceKind: "skillhub",
  sourceLabel: "Tencent SkillHub",
  ref: SKILLHUB_DEPLOY_SUMMARY.ref,
  declaredName: "deploy-audit",
  description: SKILLHUB_DEPLOY_SUMMARY.description,
  digest: "abcdef1234567890fedcba",
  versionLabel: "1.4.0",
  capabilities: {
    hasScripts: true,
    hasReferences: true,
    hasHooks: true,
    allowedTools: ["Bash", "Read"],
    contextMode: "fork",
    disableModelInvocation: false,
    userInvocable: true,
    nativeFeaturesRequired: ["hooks", "allowed-tools", "context-fork"],
  },
  skillMdText: "# Deploy Audit\nRun preflight checks before production deploys.",
  skillMdTruncated: false,
  files: [
    {
      path: "SKILL.md",
      sizeBytes: 1200,
      isScript: false,
      isReference: false,
      isSkillMd: true,
    },
    {
      path: "scripts/preflight.sh",
      sizeBytes: 2450,
      isScript: true,
      isReference: false,
      isSkillMd: false,
    },
  ],
  totalBytes: 3650,
  evaluation: {
    provider: "skillhub-trace",
    verdict: "caution",
    overallScore: 4.3,
    summary: "Contains shell preflight script; manual review recommended.",
    dimensions: [
      { name: "Security", score: 4.1, reason: "Executes local shell checks" },
      { name: "Prompt Quality", score: 4.6 },
    ],
    flags: ["shell-script"],
  },
  defaultPropagation: "trusted-all",
  expiresAt: EXPIRES,
};

const CUSTOM_PRIVATE_PREVIEW: MarketplacePreview = {
  previewId: MarketplacePreviewId.make("prev-private-1"),
  sourceId: "custom-team",
  sourceKind: "git",
  sourceLabel: "Team Internal",
  ref: CUSTOM_PRIVATE_SUMMARY.ref,
  declaredName: "internal-runbook",
  description: CUSTOM_PRIVATE_SUMMARY.description,
  digest: "99887766554433221100aa",
  versionLabel: "0.3.0",
  capabilities: {
    hasScripts: false,
    hasReferences: false,
    hasHooks: false,
    disableModelInvocation: false,
    userInvocable: true,
    nativeFeaturesRequired: [],
  },
  skillMdText: "# Internal Runbook\nVerify cluster health before failover.",
  skillMdTruncated: false,
  files: [
    {
      path: "SKILL.md",
      sizeBytes: 640,
      isScript: false,
      isReference: false,
      isSkillMd: true,
    },
  ],
  totalBytes: 640,
  defaultPropagation: "local-only",
  expiresAt: EXPIRES,
};

function makeInstallSuccessResult(
  skillId: SkillId,
  preview: MarketplacePreview,
  input: MarketplaceInstallInput,
): MarketplaceInstallResult {
  const clock = makeClock(2_000);
  const definition: SkillDefinition = {
    id: skillId,
    createdAt: NOW,
    createdByEnvironmentId: ENV_MAC,
    meta: {
      clock,
      value: {
        name: preview.declaredName,
        description: preview.description,
        source: preview.ref,
        policy: input.policy ?? "notify",
      },
    },
    desiredRelease: {
      clock,
      value: {
        digest: preview.digest,
        changeKind: "manual",
        updatedByEnvironmentId: ENV_MAC,
      },
    },
    propagation: { clock, value: input.propagation },
    scope: { clock, value: input.scope },
    deleted: { clock, value: null },
  };
  return {
    skillId,
    definition,
    installation: makeInstallation(skillId, ENV_MAC, preview.digest),
    release: makeRelease(skillId, preview.declaredName, preview.digest),
  };
}

function buildDiscoverFixture(options?: {
  readonly uiLanguage?: "en" | "zh-CN";
  readonly marketplaceEnvironmentIds?: ReadonlyArray<EnvironmentId>;
  readonly canUseMarketplace?: boolean;
  readonly catalogResult?: MarketplaceCatalogResult;
  readonly extraDefinitions?: ReadonlyArray<{
    readonly definition: SkillDefinition;
    readonly digest: string;
  }>;
  readonly searchHandler?: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: MarketplaceSearchInput;
  }) => Promise<ReturnType<typeof AsyncResult.success<MarketplaceSearchResult>>>;
  readonly previewHandler?: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: MarketplacePreviewInput;
  }) => Promise<ReturnType<typeof AsyncResult.success<MarketplacePreview>>>;
  readonly installHandler?: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: MarketplaceInstallInput;
  }) => Promise<AsyncResult.AsyncResult<MarketplaceInstallResult, SkillManagerError>>;
  readonly mutateHandler?: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: SkillMutation;
  }) => Promise<ReturnType<typeof AsyncResult.success<Record<string, never>>>>;
}) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: options?.uiLanguage ?? "en",
  });
  localStorage.removeItem(SIDEBAR_PREFERENCES_KEY);

  const installedSkillId = SkillId.make("sk-go-reviewer");
  const installedDef = makeInstalledDefinition({
    id: installedSkillId,
    name: "go-reviewer",
    digest: "dig-go-rev-1",
    sourceId: "skillhub",
    locator: "tencent/go-reviewer",
    requestedSkill: "go-reviewer",
  });

  const extraDefinitions = options?.extraDefinitions ?? [];
  const allDefs = [installedDef, ...extraDefinitions.map((entry) => entry.definition)];
  const macState: SkillSyncedState = {
    environmentId: ENV_MAC,
    definitions: allDefs,
    installations: [
      makeInstallation(installedSkillId, ENV_MAC, "dig-go-rev-1"),
      ...extraDefinitions.map((entry) =>
        makeInstallation(entry.definition.id, ENV_MAC, entry.digest),
      ),
    ],
    releases: [
      makeRelease(installedSkillId, "go-reviewer", "dig-go-rev-1"),
      ...extraDefinitions.map((entry) =>
        makeRelease(entry.definition.id, entry.definition.meta.value.name, entry.digest),
      ),
    ],
  };
  const linuxState: SkillSyncedState = {
    environmentId: ENV_LINUX,
    definitions: allDefs,
    installations: [
      makeInstallation(installedSkillId, ENV_LINUX, "dig-go-rev-1"),
      ...extraDefinitions.map((entry) =>
        makeInstallation(entry.definition.id, ENV_LINUX, entry.digest),
      ),
    ],
    releases: [
      makeRelease(installedSkillId, "go-reviewer", "dig-go-rev-1"),
      ...extraDefinitions.map((entry) =>
        makeRelease(entry.definition.id, entry.definition.meta.value.name, entry.digest),
      ),
    ],
  };

  const backendTag: TagEntity = {
    id: TAG_BACKEND,
    name: "backend",
    normalizedName: "backend",
    color: "blue",
    sortOrder: 0,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_MAC,
    deletedAt: null,
    mergedIntoTagId: null,
  };

  const registry = deriveMergedSkillsRegistry([macState, linuxState]);
  const tagRegistry = deriveMergedTagRegistry([{ tags: [backendTag], repositoryTags: [] }]);
  const bridgeStatus: SkillSyncBridgeStatus = {
    running: false,
    lastReconciledAt: NOW,
    activeTransfer: null,
    pendingEnvironmentIds: [],
    legacyEnvironmentIds: [],
    lastError: null,
  };

  const actions = {
    updatePolicyOrScope: vi.fn(async () => AsyncResult.success({})),
    resolveConflict: vi.fn(async () => AsyncResult.success({})),
    setCliExport: vi.fn(async () => AsyncResult.success({})),
    readPackageFile: vi.fn(async () => AsyncResult.success({})),
    mutate: vi.fn(
      options?.mutateHandler ??
        (async (_args: { readonly environmentId: EnvironmentId; readonly input: SkillMutation }) =>
          AsyncResult.success({})),
    ),
    inspect: vi.fn(async () => AsyncResult.success(null)),
    marketplaceCatalog: vi.fn(async () =>
      AsyncResult.success<MarketplaceCatalogResult>(
        options?.catalogResult ?? { sources: [...DEFAULT_SOURCES] },
      ),
    ),
    marketplaceSearch: vi.fn(
      options?.searchHandler ??
        (async (args: {
          readonly environmentId: EnvironmentId;
          readonly input: MarketplaceSearchInput;
        }) => {
          const all = [SKILLHUB_DEPLOY_SUMMARY, SKILLHUB_INSTALLED_SUMMARY, CUSTOM_PRIVATE_SUMMARY];
          const bySource =
            args.input.sourceId !== undefined
              ? all.filter((item) => item.sourceId === args.input.sourceId)
              : all;
          const query = (args.input.query ?? "").trim().toLowerCase();
          const filtered =
            query.length > 0
              ? bySource.filter(
                  (item) =>
                    item.name.toLowerCase().includes(query) ||
                    item.description.toLowerCase().includes(query),
                )
              : bySource;
          return AsyncResult.success<MarketplaceSearchResult>({
            items: filtered,
            hasMore: false,
            warnings: [],
          });
        }),
    ),
    marketplacePreview: vi.fn(
      options?.previewHandler ??
        (async (args: {
          readonly environmentId: EnvironmentId;
          readonly input: MarketplacePreviewInput;
        }) => {
          if (args.input.ref.kind === "git") {
            return AsyncResult.success(CUSTOM_PRIVATE_PREVIEW);
          }
          return AsyncResult.success(SKILLHUB_DEPLOY_PREVIEW);
        }),
    ),
    marketplaceInstall: vi.fn(
      options?.installHandler ??
        (async (args: {
          readonly environmentId: EnvironmentId;
          readonly input: MarketplaceInstallInput;
        }) => {
          const preview =
            args.input.previewId === CUSTOM_PRIVATE_PREVIEW.previewId
              ? CUSTOM_PRIVATE_PREVIEW
              : SKILLHUB_DEPLOY_PREVIEW;
          return AsyncResult.success(
            makeInstallSuccessResult(
              SkillId.make(`sk-${preview.declaredName}`),
              preview,
              args.input,
            ),
          );
        }),
    ),
    setBridgeOptIn: vi.fn(async () => AsyncResult.success({})),
    reconcileNow: vi.fn(async () => AsyncResult.success({})),
  };

  const overrides: SkillsWorkbenchOverrides = {
    registry,
    tagRegistry,
    bridgeStatus,
    environments: [
      { environmentId: ENV_MAC, label: "MacBook Pro", connected: true },
      { environmentId: ENV_LINUX, label: "GM3Pro", connected: true },
    ],
    marketplaceEnvironmentIds: options?.marketplaceEnvironmentIds ?? [ENV_MAC, ENV_LINUX],
    environmentLabels: new Map<EnvironmentId, string>([
      [ENV_MAC, "MacBook Pro"],
      [ENV_LINUX, "GM3Pro"],
    ]),
    actions: actions as unknown as NonNullable<SkillsWorkbenchOverrides["actions"]>,
    permissions: {
      canManage: true,
      canUpdatePolicy: true,
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
      canReadPackageFile: true,
      canUseMarketplace: options?.canUseMarketplace ?? true,
    },
  };

  return { overrides, actions };
}

it("loads catalog and default marketplace rankings on Discover tab, rendering source pills and Installed badge", async () => {
  const { overrides, actions } = buildDiscoverFixture();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));

  expect(actions.marketplaceCatalog).toHaveBeenCalledWith(
    { environmentId: ENV_MAC, input: {} },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(actions.marketplaceSearch).toHaveBeenCalledWith(
    {
      environmentId: ENV_MAC,
      input: {
        sort: "popular",
        verifiedOnly: false,
        page: 1,
        pageSize: 20,
      },
    },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );

  await expect.element(screen.getByRole("button", { name: "Tencent SkillHub" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "skills.sh" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "ClawHub" })).toBeVisible();

  await expect.element(screen.getByText("deploy-audit")).toBeVisible();
  await expect.element(screen.getByText("12.4k")).toBeVisible();
  const installedRow = screen.container.querySelector<HTMLElement>(
    '[data-marketplace-row="go-reviewer"]',
  );
  expect(installedRow?.textContent).toContain("Installed");
});

it("supports keyword search, source switching, and shows non-blocking partial source warnings", async () => {
  const { overrides, actions } = buildDiscoverFixture({
    searchHandler: async (args) => {
      if (args.input.sourceId === "skills-sh") {
        return AsyncResult.success<MarketplaceSearchResult>({
          items: [
            {
              ...SKILLHUB_DEPLOY_SUMMARY,
              sourceId: "skills-sh",
              sourceKind: "skills",
              sourceLabel: "skills.sh",
              slug: "vercel-deploy",
              name: "vercel-deploy",
              description: "Deploy static apps with skills.sh",
              ref: {
                kind: "skills",
                sourceId: "community",
                locator: "vercel/skills",
                requestedSkill: "vercel-deploy",
              },
            },
          ],
          hasMore: false,
          warnings: [],
        });
      }
      return AsyncResult.success<MarketplaceSearchResult>({
        items: [SKILLHUB_DEPLOY_SUMMARY],
        hasMore: false,
        warnings: [
          {
            sourceId: "clawhub",
            sourceLabel: "ClawHub",
            reason: "network",
            message: "ClawHub timed out after 5s",
          },
        ],
      });
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));

  // Non-blocking warning banner renders alongside healthy source results.
  await expect.element(screen.getByText("ClawHub: ClawHub timed out after 5s")).toBeVisible();
  await expect.element(screen.getByText("deploy-audit")).toBeVisible();

  // Keyword search submitted with Enter triggers immediate marketplaceSearch.
  const searchInput = screen.getByRole("textbox", { name: "Search marketplace skills" });
  await userEvent.fill(searchInput, "deploy");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(actions.marketplaceSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: ENV_MAC,
        input: expect.objectContaining({ query: "deploy", page: 1 }),
      }),
      expect.anything(),
    );
  });

  // Switch source pill to skills.sh.
  await userEvent.click(screen.getByRole("button", { name: "skills.sh" }));
  await expect.element(screen.getByText("vercel-deploy")).toBeVisible();
  expect(actions.marketplaceSearch).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: ENV_MAC,
      input: expect.objectContaining({ sourceId: "skills-sh", query: "deploy" }),
    }),
    expect.anything(),
  );
});

it("loads digest-locked preview with TRACE evaluation, script warnings, file tree, zero-leakage defaults, and exact digest install", async () => {
  const { overrides, actions } = buildDiscoverFixture();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect.element(screen.getByText("deploy-audit")).toBeVisible();

  // Open public SkillHub skill preview.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="deploy-audit"]')!,
  );

  await expect.element(page.getByText("abcdef123456")).toBeVisible();
  await expect.element(page.getByText("Tencent TRACE")).toBeVisible();
  await expect.element(page.getByText("Security")).toBeVisible();
  await expect.element(page.getByText("Prompt Quality")).toBeVisible();
  await expect.element(page.getByText("View dimension details")).toBeVisible();
  await expect.element(page.getByText("Executes local shell checks")).not.toBeVisible();
  await userEvent.click(page.getByText("View dimension details"));
  await expect.element(page.getByText("Executes local shell checks")).toBeVisible();
  await expect
    .element(
      page.getByText("Contains 1 executable script. Review package files before installing."),
    )
    .toBeVisible();
  await expect.element(page.getByText("allowed-tools")).toBeVisible();
  await expect.element(page.getByText("context: fork")).toBeVisible();
  await expect
    .element(page.getByText(/Run preflight checks before production deploys\./))
    .toBeVisible();

  // Inspect Files tab.
  await userEvent.click(page.getByRole("tab", { name: "Files (2)" }));
  await expect.element(page.getByText("scripts/preflight.sh")).toBeVisible();

  // Public source defaults to All trusted environments.
  await expect
    .element(page.getByRole("button", { name: "All trusted environments" }))
    .toHaveAttribute("aria-pressed", "true");

  // Select #backend tag group and confirm install.
  await userEvent.click(page.getByRole("button", { name: "#backend" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm install" }));

  expect(actions.marketplaceInstall).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      previewId: MarketplacePreviewId.make("prev-deploy-1"),
      expectedDigest: "abcdef1234567890fedcba",
      propagation: { mode: "trusted-all" },
      scope: {
        environments: { mode: "all" },
        tags: { mode: "selected", ids: [TAG_BACKEND] },
      },
      policy: "notify",
    },
  });
  await expect.element(page.getByRole("button", { name: "View in My Skills" })).toBeVisible();

  // Close sheet if compact, then inspect private custom Git skill -> defaults to Only this environment.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="internal-runbook"]')!,
  );
  await expect.element(page.getByText("998877665544")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Only this environment" }))
    .toHaveAttribute("aria-pressed", "true");

  await userEvent.click(page.getByRole("button", { name: "Confirm install" }));
  expect(actions.marketplaceInstall).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: {
      previewId: MarketplacePreviewId.make("prev-private-1"),
      expectedDigest: "99887766554433221100aa",
      propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
      scope: {
        environments: { mode: "all" },
        tags: { mode: "all" },
      },
      policy: "notify",
    },
  });
});

it("handles TOCTOU candidate-changed install failure without silent retry and lets user reload preview", async () => {
  let previewCount = 0;
  const { overrides, actions } = buildDiscoverFixture({
    previewHandler: async () => {
      previewCount += 1;
      return AsyncResult.success({
        ...SKILLHUB_DEPLOY_PREVIEW,
        previewId: MarketplacePreviewId.make(`prev-deploy-${previewCount}`),
        digest: previewCount === 1 ? "111111111111aaaa" : "222222222222bbbb",
      });
    },
    installHandler: async (args) => {
      if (args.input.expectedDigest === "111111111111aaaa") {
        return AsyncResult.failure(
          Cause.fail(
            new SkillManagerError({
              operation: "install",
              reason: "candidate-changed",
              diagnostics: "Expected skill digest does not match the previewed package.",
            }),
          ),
        );
      }
      return AsyncResult.success(
        makeInstallSuccessResult(
          SkillId.make("sk-deploy-audit"),
          { ...SKILLHUB_DEPLOY_PREVIEW, digest: "222222222222bbbb" },
          args.input,
        ),
      );
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect.element(screen.getByText("deploy-audit")).toBeVisible();
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="deploy-audit"]')!,
  );

  await expect.element(page.getByText("111111111111")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Confirm install" }));

  // Must NOT silently retry; shows explicit candidate-changed banner and disables Confirm install.
  expect(actions.marketplaceInstall).toHaveBeenCalledTimes(1);
  await expect
    .element(
      page.getByText(
        "The upstream skill package changed after preview. Reload the preview and verify the new digest before installing.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Confirm install" })).toBeDisabled();

  // Reload preview fetches the fresh digest and re-enables installation.
  await userEvent.click(page.getByRole("button", { name: "Reload preview" }));
  await expect.element(page.getByText("222222222222")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Confirm install" })).toBeEnabled();
});

it("validates custom source URLs inline, submits source.save, refreshes catalog, and confirms custom source removal", async () => {
  const { overrides, actions } = buildDiscoverFixture();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <ConfirmDialogHost />
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect.element(screen.getByRole("button", { name: "Add source" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Add source" }));

  const nameInput = page.getByRole("textbox", { name: "Source name" });
  const urlInput = page.getByRole("textbox", { name: "Source URL" });
  const submitButton = page.getByRole("dialog").getByRole("button", { name: "Add source" });

  // Invalid URL is blocked inline without calling mutate.
  await userEvent.fill(nameInput, "Bad Source");
  await userEvent.fill(urlInput, "file:///etc/passwd");
  await userEvent.click(submitButton);
  await expect
    .element(
      page.getByText("Enter a valid HTTPS, SSH, or localhost HTTP URL with a safe optional #ref."),
    )
    .toBeVisible();
  expect(actions.mutate).not.toHaveBeenCalled();

  // Valid marketplace.json URL submits source.save with kind="marketplace" and refreshes catalog.
  const catalogCallsBefore = actions.marketplaceCatalog.mock.calls.length;
  await userEvent.clear(nameInput);
  await userEvent.fill(nameInput, "Partner Catalog");
  await userEvent.clear(urlInput);
  await userEvent.fill(urlInput, "https://skills.example.com/.claude-plugin/marketplace.json");
  await userEvent.click(submitButton);

  expect(actions.mutate).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      type: "source.save",
      source: expect.objectContaining({
        label: "Partner Catalog",
        kind: "marketplace",
        enabled: true,
        registry: "https://skills.example.com/.claude-plugin/marketplace.json",
      }),
    },
  });
  await vi.waitFor(() => {
    expect(actions.marketplaceCatalog.mock.calls.length).toBeGreaterThan(catalogCallsBefore);
  });

  // Removing a custom removable source prompts confirmation and submits source.remove.
  await userEvent.click(screen.getByRole("button", { name: "Remove source Team Internal" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(actions.mutate).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: {
      type: "source.remove",
      sourceId: "custom-team",
    },
  });
});

it("degrades gracefully without issuing marketplace RPCs when no environment supports skillMarketplace or permission is missing", async () => {
  const unsupported = buildDiscoverFixture({ marketplaceEnvironmentIds: [] });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={unsupported.overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect
    .element(screen.getByText("Marketplace discovery requires a newer server"))
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open legacy settings" }))
    .toHaveAttribute("href", "/settings/skills");
  expect(unsupported.actions.marketplaceCatalog).not.toHaveBeenCalled();
  expect(unsupported.actions.marketplaceSearch).not.toHaveBeenCalled();
  expect(unsupported.actions.marketplacePreview).not.toHaveBeenCalled();
  expect(unsupported.actions.marketplaceInstall).not.toHaveBeenCalled();

  const noPermission = buildDiscoverFixture({
    marketplaceEnvironmentIds: [ENV_MAC],
    canUseMarketplace: false,
  });
  await screen.rerender(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={noPermission.overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );

  await expect
    .element(
      screen.getByText(
        "Provider management permission is required on MacBook Pro to browse, add sources, or install skills from the marketplace.",
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Add source" })).toBeDisabled();
  expect(noPermission.actions.marketplaceCatalog).not.toHaveBeenCalled();
  expect(noPermission.actions.marketplaceSearch).not.toHaveBeenCalled();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function useDesktopViewport(): Promise<AsyncDisposable> {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return {
    [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
  };
}

const MTSKILLS_SOURCE: MarketplaceSourceDescriptor = {
  id: "meituan",
  label: "Meituan mtskills",
  kind: "mtskills",
  builtIn: true,
  enabled: true,
  defaultPropagation: "local-only",
  capabilities: {
    search: true,
    browse: true,
    evaluation: false,
    removable: false,
  },
};

const MTSKILLS_PRIVATE_SUMMARY: MarketplaceSkillSummary = {
  sourceId: "meituan",
  sourceKind: "mtskills",
  sourceLabel: "Meituan mtskills",
  ref: {
    kind: "mtskills",
    sourceId: "meituan",
    locator: "mt-ops-check",
    requestedSkill: "mt-ops-check",
  },
  slug: "mt-ops-check",
  name: "mt-ops-check",
  description: "Internal Meituan deployment check",
  version: "1.0.0",
  verified: false,
  defaultPropagation: "local-only",
};

const MTSKILLS_PRIVATE_PREVIEW: MarketplacePreview = {
  previewId: MarketplacePreviewId.make("prev-mtskills-1"),
  sourceId: "meituan",
  sourceKind: "mtskills",
  sourceLabel: "Meituan mtskills",
  ref: MTSKILLS_PRIVATE_SUMMARY.ref,
  declaredName: "mt-ops-check",
  description: MTSKILLS_PRIVATE_SUMMARY.description,
  digest: "7766554433221100ffaa",
  versionLabel: "1.0.0",
  capabilities: {
    hasScripts: false,
    hasReferences: false,
    hasHooks: false,
    disableModelInvocation: false,
    userInvocable: true,
    nativeFeaturesRequired: [],
  },
  skillMdText: "# MT Ops Check\nInternal service health check.",
  skillMdTruncated: false,
  files: [
    {
      path: "SKILL.md",
      sizeBytes: 420,
      isScript: false,
      isReference: false,
      isSkillMd: true,
    },
  ],
  totalBytes: 420,
  defaultPropagation: "local-only",
  expiresAt: EXPIRES,
};

it("clears stale preview drawer when removing the previewed custom source or adding a source, and blocks removing built-in sources", async () => {
  await using _viewport = await useDesktopViewport();
  const { overrides, actions } = buildDiscoverFixture({
    catalogResult: {
      sources: [
        {
          ...DEFAULT_SOURCES[0]!,
          capabilities: { ...DEFAULT_SOURCES[0]!.capabilities, removable: true },
        },
        ...DEFAULT_SOURCES.slice(1),
      ],
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <ConfirmDialogHost />
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect.element(screen.getByText("internal-runbook")).toBeVisible();

  // Built-in source must never render a remove button even if removable capability is set.
  await expect
    .element(screen.getByRole("button", { name: "Remove source Tencent SkillHub" }))
    .not.toBeInTheDocument();

  // Open preview for custom source skill, then delete that custom source.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="internal-runbook"]')!,
  );
  await expect.element(page.getByText("998877665544")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Confirm install" })).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Remove source Team Internal" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));

  expect(actions.mutate).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      type: "source.remove",
      sourceId: "custom-team",
    },
  });

  // Preview drawer is cleared so the deleted source cannot be installed again.
  await expect
    .element(
      screen.getByText(
        "Select a marketplace skill to inspect its digest-locked preview, security report, and install scope.",
      ),
    )
    .toBeVisible();
  expect(
    screen.container.querySelector('[data-marketplace-preview-drawer="internal-runbook"]'),
  ).toBeNull();
  await expect
    .element(page.getByRole("button", { name: "Confirm install" }))
    .not.toBeInTheDocument();

  // Adding a custom source also clears any open stale preview drawer.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="deploy-audit"]')!,
  );
  await expect.element(page.getByText("abcdef123456")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Add source" }));
  await userEvent.fill(page.getByRole("textbox", { name: "Source name" }), "Partner Catalog");
  await userEvent.fill(
    page.getByRole("textbox", { name: "Source URL" }),
    "https://skills.example.com/.claude-plugin/marketplace.json",
  );
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add source" }));

  await expect
    .element(
      screen.getByText(
        "Select a marketplace skill to inspect its digest-locked preview, security report, and install scope.",
      ),
    )
    .toBeVisible();
  expect(
    screen.container.querySelector('[data-marketplace-preview-drawer="deploy-audit"]'),
  ).toBeNull();
});

it("disables consumed previewId after install, allows reinstall after Reload preview, and jumps to My Skills clearing filters and selecting the target skill", async () => {
  await using _viewport = await useDesktopViewport();
  let previewCount = 0;

  const alphaDef = makeInstalledDefinition({
    id: SkillId.make("sk-alpha-helper"),
    name: "alpha-helper",
    digest: "dig-alpha-1",
    sourceId: "skillhub",
    locator: "tencent/alpha-helper",
    requestedSkill: "alpha-helper",
  });

  const { overrides, actions } = buildDiscoverFixture({
    extraDefinitions: [{ definition: alphaDef, digest: "dig-alpha-1" }],
    previewHandler: async () => {
      previewCount += 1;
      return AsyncResult.success({
        ...SKILLHUB_DEPLOY_PREVIEW,
        previewId: MarketplacePreviewId.make(`prev-deploy-${previewCount}`),
        digest: previewCount === 1 ? "1111aaaa2222bbbb" : "3333cccc4444dddd",
      });
    },
    installHandler: async (args) => {
      const preview = {
        ...SKILLHUB_DEPLOY_PREVIEW,
        previewId: args.input.previewId,
        digest: args.input.expectedDigest,
      };
      const installed = makeInstallSuccessResult(
        SkillId.make("sk-deploy-audit"),
        preview,
        args.input,
      );
      return AsyncResult.success(installed);
    },
  });

  function StatefulDiscoverWorkbench() {
    const [extraInstalled, setExtraInstalled] = useState<MarketplaceInstallResult | null>(null);
    const baseActions = overrides.actions!;
    const wrappedActions: NonNullable<SkillsWorkbenchOverrides["actions"]> = {
      ...baseActions,
      marketplaceInstall: (async (args: {
        readonly environmentId: EnvironmentId;
        readonly input: MarketplaceInstallInput;
      }) => {
        const result = await baseActions.marketplaceInstall(args);
        if (result._tag === "Success") {
          setExtraInstalled(result.value);
        }
        return result;
      }) as NonNullable<SkillsWorkbenchOverrides["actions"]>["marketplaceInstall"],
    };

    const currentRegistry =
      extraInstalled === null
        ? overrides.registry!
        : deriveMergedSkillsRegistry([
            {
              environmentId: ENV_MAC,
              definitions: [...overrides.registry!.definitions, extraInstalled.definition],
              installations: [
                ...overrides
                  .registry!.definitions.map((def) =>
                    overrides.registry!.installationsBySkillId.get(def.id)?.get(ENV_MAC),
                  )
                  .filter((inst): inst is SkillInstallation => inst !== undefined),
                extraInstalled.installation,
              ],
              releases: [
                ...overrides
                  .registry!.definitions.map((def) => {
                    const digest = def.desiredRelease.value.digest;
                    return overrides.registry!.releasesByKey.get(`${def.id}:${digest}`);
                  })
                  .filter((rel): rel is SkillRelease => rel !== undefined),
                extraInstalled.release,
              ],
            },
            {
              environmentId: ENV_LINUX,
              definitions: [...overrides.registry!.definitions, extraInstalled.definition],
              installations: overrides
                .registry!.definitions.map((def) =>
                  overrides.registry!.installationsBySkillId.get(def.id)?.get(ENV_LINUX),
                )
                .filter((inst): inst is SkillInstallation => inst !== undefined),
              releases: [],
            },
          ]);

    return (
      <SkillsPage
        overrides={{ ...overrides, actions: wrappedActions, registry: currentRegistry }}
      />
    );
  }

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <StatefulDiscoverWorkbench />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  // Apply a My Skills search filter that would hide deploy-audit unless cleared on jump.
  const mySkillsSearch = screen.getByRole("textbox", { name: "Search skills" });
  await userEvent.fill(mySkillsSearch, "alpha");
  await expect.element(screen.getByRole("heading", { name: "alpha-helper" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: /go-reviewer/ })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect.element(screen.getByText("deploy-audit")).toBeVisible();
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="deploy-audit"]')!,
  );
  await expect.element(page.getByText("1111aaaa2222")).toBeVisible();

  // First install succeeds and locks the consumed previewId.
  await userEvent.click(page.getByRole("button", { name: "Confirm install" }));
  expect(actions.marketplaceInstall).toHaveBeenCalledTimes(1);
  expect(actions.marketplaceInstall).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        previewId: MarketplacePreviewId.make("prev-deploy-1"),
        expectedDigest: "1111aaaa2222bbbb",
      }),
    }),
  );

  const installedButton = page.getByRole("button", { name: "Installed", exact: true });
  await expect.element(installedButton).toBeDisabled();
  await expect
    .element(
      page.getByText(
        "Installed deploy-audit on MacBook Pro. Reload preview to install again with different settings.",
      ),
    )
    .toBeVisible();

  // Reload preview clears the old success banner and enables reinstalling with a fresh previewId.
  await userEvent.click(page.getByRole("button", { name: "Reload preview" }));
  await expect.element(page.getByText("3333cccc4444")).toBeVisible();
  await expect
    .element(
      page.getByText(
        "Installed deploy-audit on MacBook Pro. Reload preview to install again with different settings.",
      ),
    )
    .not.toBeInTheDocument();

  const reinstallButton = page.getByRole("button", { name: "Reinstall / Update" });
  await expect.element(reinstallButton).toBeEnabled();
  await userEvent.click(reinstallButton);
  expect(actions.marketplaceInstall).toHaveBeenCalledTimes(2);
  expect(actions.marketplaceInstall).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        previewId: MarketplacePreviewId.make("prev-deploy-2"),
        expectedDigest: "3333cccc4444dddd",
      }),
    }),
  );
  await expect.element(page.getByRole("button", { name: "Installed", exact: true })).toBeDisabled();

  // View in My Skills switches back to My Skills, clears filters, and selects deploy-audit.
  await userEvent.click(page.getByRole("button", { name: "View in My Skills" }));
  await expect
    .element(screen.getByRole("tab", { name: "My Skills" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByRole("textbox", { name: "Search skills" })).toHaveValue("");
  await expect.element(screen.getByRole("heading", { name: "deploy-audit" })).toBeVisible();
  const targetRow = screen.container.querySelector<HTMLElement>(
    '[data-skill-row="shared:sk-deploy-audit"]',
  );
  expect(targetRow).not.toBeNull();
  expect(targetRow?.getAttribute("aria-selected")).toBe("true");
});

it("defaults private sources (mtskills and git) to current environment only when switching to selected-environments and guards empty propagation and scope", async () => {
  await using _viewport = await useDesktopViewport();
  const { overrides } = buildDiscoverFixture({
    catalogResult: {
      sources: [MTSKILLS_SOURCE, ...DEFAULT_SOURCES],
    },
    searchHandler: async () =>
      AsyncResult.success<MarketplaceSearchResult>({
        items: [MTSKILLS_PRIVATE_SUMMARY, CUSTOM_PRIVATE_SUMMARY, SKILLHUB_DEPLOY_SUMMARY],
        hasMore: false,
        warnings: [],
      }),
    previewHandler: async (args) => {
      if (args.input.ref.kind === "mtskills") {
        return AsyncResult.success(MTSKILLS_PRIVATE_PREVIEW);
      }
      if (args.input.ref.kind === "git") {
        return AsyncResult.success(CUSTOM_PRIVATE_PREVIEW);
      }
      return AsyncResult.success(SKILLHUB_DEPLOY_PREVIEW);
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect.element(screen.getByText("mt-ops-check")).toBeVisible();

  // Private mtskills source starts as Only this environment; switching to Selected environments keeps only current env checked.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="mt-ops-check"]')!,
  );
  await expect.element(page.getByText("776655443322")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Only this environment" }))
    .toHaveAttribute("aria-pressed", "true");

  await userEvent.click(page.getByRole("button", { name: "Selected environments" }));
  const propagationGroup = page.getByRole("group", { name: "Propagation policy" });
  const propMacButton = propagationGroup.getByRole("button", { name: "MacBook Pro" });
  const propLinuxButton = propagationGroup.getByRole("button", { name: "GM3Pro" });
  await expect.element(propMacButton).toHaveAttribute("aria-pressed", "true");
  await expect.element(propLinuxButton).toHaveAttribute("aria-pressed", "false");

  // Emptying selected-environments propagation disables install and shows alert.
  await userEvent.click(propMacButton);
  await expect
    .element(page.getByText("Select at least one environment for propagation."))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Confirm install" })).toBeDisabled();
  await userEvent.click(propMacButton);
  await expect.element(page.getByRole("button", { name: "Confirm install" })).toBeEnabled();

  // Emptying selected environment scope displays fail-closed warning.
  const envScopeGroup = page.getByRole("group", { name: "Environment scope" });
  const scopeMacButton = envScopeGroup.getByRole("button", { name: "MacBook Pro" });
  await userEvent.click(scopeMacButton);
  await userEvent.click(scopeMacButton);
  await expect
    .element(
      page.getByText(
        "No environments selected; this skill will stay inactive until at least one environment is chosen.",
      ),
    )
    .toBeVisible();

  // Footer target environment label carries data-privacy="project".
  await expect
    .element(page.getByText("Target: MacBook Pro · 776655443322"))
    .toHaveAttribute("data-privacy", "project");

  // Private custom git source also defaults to current environment only in Selected environments.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="internal-runbook"]')!,
  );
  await expect.element(page.getByText("998877665544")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Selected environments" }));
  await expect
    .element(
      page
        .getByRole("group", { name: "Propagation policy" })
        .getByRole("button", { name: "MacBook Pro" }),
    )
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(
      page
        .getByRole("group", { name: "Propagation policy" })
        .getByRole("button", { name: "GM3Pro" }),
    )
    .toHaveAttribute("aria-pressed", "false");

  // Public source pre-selects all connected environments when switching to Selected environments.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="deploy-audit"]')!,
  );
  await expect.element(page.getByText("abcdef123456")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Selected environments" }));
  await expect
    .element(
      page
        .getByRole("group", { name: "Propagation policy" })
        .getByRole("button", { name: "MacBook Pro" }),
    )
    .toHaveAttribute("aria-pressed", "true");
  await expect
    .element(
      page
        .getByRole("group", { name: "Propagation policy" })
        .getByRole("button", { name: "GM3Pro" }),
    )
    .toHaveAttribute("aria-pressed", "true");
});

it("blocks malicious or empty-host homepageUrl values while rendering valid https upstream links", async () => {
  await using _viewport = await useDesktopViewport();
  const jsUrlSummary: MarketplaceSkillSummary = {
    ...SKILLHUB_DEPLOY_SUMMARY,
    slug: "js-url-skill",
    name: "js-url-skill",
    ref: { ...SKILLHUB_DEPLOY_SUMMARY.ref, requestedSkill: "js-url-skill" },
    homepageUrl: "javascript:alert(1)",
  };
  const emptyHostSummary: MarketplaceSkillSummary = {
    ...SKILLHUB_DEPLOY_SUMMARY,
    slug: "empty-host-skill",
    name: "empty-host-skill",
    ref: { ...SKILLHUB_DEPLOY_SUMMARY.ref, requestedSkill: "empty-host-skill" },
    homepageUrl: "https:///",
  };
  const queryOnlyHostSummary: MarketplaceSkillSummary = {
    ...SKILLHUB_DEPLOY_SUMMARY,
    slug: "query-host-skill",
    name: "query-host-skill",
    ref: { ...SKILLHUB_DEPLOY_SUMMARY.ref, requestedSkill: "query-host-skill" },
    homepageUrl: "https://?x",
  };

  const { overrides } = buildDiscoverFixture({
    searchHandler: async () =>
      AsyncResult.success<MarketplaceSearchResult>({
        items: [jsUrlSummary, emptyHostSummary, queryOnlyHostSummary, SKILLHUB_DEPLOY_SUMMARY],
        hasMore: false,
        warnings: [],
      }),
    previewHandler: async (args) =>
      AsyncResult.success({
        ...SKILLHUB_DEPLOY_PREVIEW,
        declaredName: args.input.ref.requestedSkill,
        digest: `${args.input.ref.requestedSkill.slice(0, 8)}-digest-0001`,
      }),
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));

  for (const slug of ["js-url-skill", "empty-host-skill", "query-host-skill"] as const) {
    await userEvent.click(
      screen.container.querySelector<HTMLElement>(`[data-marketplace-row="${slug}"]`)!,
    );
    await expect.element(page.getByText(`${slug.slice(0, 8)}-dig`)).toBeVisible();
    await expect.element(page.getByRole("link", { name: "Upstream" })).not.toBeInTheDocument();
  }

  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="deploy-audit"]')!,
  );
  await expect
    .element(page.getByRole("link", { name: "Upstream" }))
    .toHaveAttribute("href", "https://skillhub.cn/skills/deploy-audit");
});

it("ignores stale out-of-order search and preview responses when newer requests settle first", async () => {
  await using _viewport = await useDesktopViewport();
  const slowSearch =
    createDeferred<ReturnType<typeof AsyncResult.success<MarketplaceSearchResult>>>();
  const slowPreview = createDeferred<ReturnType<typeof AsyncResult.success<MarketplacePreview>>>();

  const slowSkillSummary: MarketplaceSkillSummary = {
    ...SKILLHUB_DEPLOY_SUMMARY,
    slug: "slow-preview-skill",
    name: "slow-preview-skill",
    ref: { ...SKILLHUB_DEPLOY_SUMMARY.ref, requestedSkill: "slow-preview-skill" },
  };
  const fastSkillSummary: MarketplaceSkillSummary = {
    ...SKILLHUB_DEPLOY_SUMMARY,
    slug: "fast-preview-skill",
    name: "fast-preview-skill",
    ref: { ...SKILLHUB_DEPLOY_SUMMARY.ref, requestedSkill: "fast-preview-skill" },
  };

  const { overrides } = buildDiscoverFixture({
    searchHandler: async (args) => {
      if (args.input.query === "slow") {
        return slowSearch.promise;
      }
      if (args.input.query === "fast") {
        return AsyncResult.success<MarketplaceSearchResult>({
          items: [slowSkillSummary, fastSkillSummary],
          hasMore: false,
          warnings: [],
        });
      }
      return AsyncResult.success<MarketplaceSearchResult>({
        items: [SKILLHUB_DEPLOY_SUMMARY],
        hasMore: false,
        warnings: [],
      });
    },
    previewHandler: async (args) => {
      if (args.input.ref.requestedSkill === "slow-preview-skill") {
        return slowPreview.promise;
      }
      return AsyncResult.success({
        ...SKILLHUB_DEPLOY_PREVIEW,
        previewId: MarketplacePreviewId.make("prev-fast-1"),
        declaredName: "fast-preview-skill",
        digest: "bbbb2222bbbb2222",
        skillMdText: "# Fast Fresh Preview",
      });
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));
  await expect.element(screen.getByText("deploy-audit")).toBeVisible();

  // Trigger a slow search, then immediately submit a fast search that resolves first.
  const searchInput = screen.getByRole("textbox", { name: "Search marketplace skills" });
  await userEvent.fill(searchInput, "slow");
  await userEvent.keyboard("{Enter}");
  await userEvent.clear(searchInput);
  await userEvent.fill(searchInput, "fast");
  await userEvent.keyboard("{Enter}");

  await expect.element(screen.getByText("fast-preview-skill")).toBeVisible();

  // Resolving the stale slow search must not overwrite the newer search results.
  slowSearch.resolve(
    AsyncResult.success<MarketplaceSearchResult>({
      items: [
        {
          ...SKILLHUB_DEPLOY_SUMMARY,
          slug: "stale-slow-result",
          name: "stale-slow-result",
          ref: { ...SKILLHUB_DEPLOY_SUMMARY.ref, requestedSkill: "stale-slow-result" },
        },
      ],
      hasMore: false,
      warnings: [],
    }),
  );
  await Promise.resolve();
  await expect.element(screen.getByText("fast-preview-skill")).toBeVisible();
  await expect.element(screen.getByText("stale-slow-result")).not.toBeInTheDocument();

  // Trigger a slow preview, then switch to a fast preview that resolves first.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="slow-preview-skill"]')!,
  );
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="fast-preview-skill"]')!,
  );
  await expect.element(page.getByText("bbbb2222bbbb")).toBeVisible();
  await expect.element(page.getByText("# Fast Fresh Preview")).toBeVisible();

  // Resolving the stale preview must not overwrite the currently selected preview.
  slowPreview.resolve(
    AsyncResult.success({
      ...SKILLHUB_DEPLOY_PREVIEW,
      previewId: MarketplacePreviewId.make("prev-slow-stale"),
      declaredName: "slow-preview-skill",
      digest: "aaaa1111aaaa1111",
      skillMdText: "# Stale Slow Preview",
    }),
  );
  await Promise.resolve();
  await expect.element(page.getByText("bbbb2222bbbb")).toBeVisible();
  await expect.element(page.getByText("# Fast Fresh Preview")).toBeVisible();
  await expect.element(page.getByText("# Stale Slow Preview")).not.toBeInTheDocument();
});

it("renders accurate Chinese labels for mtskills source and pinned update policy", async () => {
  await using _viewport = await useDesktopViewport();
  const { overrides } = buildDiscoverFixture({
    uiLanguage: "zh-CN",
    catalogResult: {
      sources: [MTSKILLS_SOURCE, ...DEFAULT_SOURCES],
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills", locale: "zh" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "发现市场" }));
  await expect.element(screen.getByRole("button", { name: "美团 mtskills" })).toBeVisible();
  await expect.element(screen.getByText("美团 mtskills 安装器")).not.toBeInTheDocument();

  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-marketplace-row="deploy-audit"]')!,
  );
  await expect.element(page.getByText("abcdef123456")).toBeVisible();
  await expect.element(page.getByText("查看各维度详情")).toBeVisible();

  await userEvent.click(page.getByRole("combobox", { name: "更新策略" }));
  await expect.element(page.getByRole("option", { name: "固定版本" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "置顶" })).not.toBeInTheDocument();
});

it("deduplicates duplicate page-1 search items, preserves custom mtskills labels, and immediately clears preview while disabling removing source rows", async () => {
  await using _viewport = await useDesktopViewport();
  const removeGate =
    createDeferred<ReturnType<typeof AsyncResult.success<Record<string, never>>>>();
  const customMtskillsSource: MarketplaceSourceDescriptor = {
    id: "custom-mt-mirror",
    label: "Team MT Mirror",
    kind: "mtskills",
    builtIn: false,
    enabled: true,
    defaultPropagation: "local-only",
    capabilities: {
      search: true,
      browse: true,
      evaluation: false,
      removable: false,
    },
  };

  const { overrides } = buildDiscoverFixture({
    catalogResult: {
      sources: [customMtskillsSource, ...DEFAULT_SOURCES],
    },
    searchHandler: async () =>
      AsyncResult.success<MarketplaceSearchResult>({
        items: [
          SKILLHUB_DEPLOY_SUMMARY,
          SKILLHUB_DEPLOY_SUMMARY,
          CUSTOM_PRIVATE_SUMMARY,
          CUSTOM_PRIVATE_SUMMARY,
        ],
        hasMore: false,
        warnings: [],
      }),
    mutateHandler: async (args) => {
      if (args.input.type === "source.remove") {
        return removeGate.promise;
      }
      return AsyncResult.success({});
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <ConfirmDialogHost />
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Discover" }));

  // Custom non-built-in mtskills source keeps its custom label instead of falling back to Meituan mtskills.
  await expect.element(screen.getByRole("button", { name: "Team MT Mirror" })).toBeVisible();

  // Duplicate page-1 items are deduplicated to 2 unique rows.
  await expect.element(screen.getByText("2 skills")).toBeVisible();
  expect(screen.container.querySelectorAll('[data-marketplace-row="deploy-audit"]').length).toBe(1);
  expect(
    screen.container.querySelectorAll('[data-marketplace-row="internal-runbook"]').length,
  ).toBe(1);

  // Open custom source preview, start removal, and verify preview clears immediately and row is disabled while in-flight.
  const privateRow = screen.container.querySelector<HTMLButtonElement>(
    '[data-marketplace-row="internal-runbook"]',
  )!;
  await userEvent.click(privateRow);
  await expect.element(page.getByText("998877665544")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Remove source Team Internal" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));

  // Before source.remove resolves: preview is already dismissed and the row is disabled.
  expect(
    screen.container.querySelector('[data-marketplace-preview-drawer="internal-runbook"]'),
  ).toBeNull();
  await expect.element(screen.getByRole("option", { name: /internal-runbook/ })).toBeDisabled();

  removeGate.resolve(AsyncResult.success({}));
  await expect.element(screen.getByRole("option", { name: /internal-runbook/ })).toBeEnabled();
});
