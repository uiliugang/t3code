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
  readonly marketplaceEnvironmentIds?: ReadonlyArray<EnvironmentId>;
  readonly canUseMarketplace?: boolean;
  readonly catalogResult?: MarketplaceCatalogResult;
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
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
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

  const macState: SkillSyncedState = {
    environmentId: ENV_MAC,
    definitions: [installedDef],
    installations: [makeInstallation(installedSkillId, ENV_MAC, "dig-go-rev-1")],
    releases: [makeRelease(installedSkillId, "go-reviewer", "dig-go-rev-1")],
  };
  const linuxState: SkillSyncedState = {
    environmentId: ENV_LINUX,
    definitions: [installedDef],
    installations: [makeInstallation(installedSkillId, ENV_LINUX, "dig-go-rev-1")],
    releases: [makeRelease(installedSkillId, "go-reviewer", "dig-go-rev-1")],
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
