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
  SkillId,
  TagId,
  type SkillDefinition,
  type SkillInstallation,
  type SkillRelease,
  type SkillSnapshot,
  type SkillSyncedState,
  type TagEntity,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SidebarChromeFooter } from "../sidebar/SidebarChrome";
import { SIDEBAR_PREFERENCES_KEY } from "../sidebar/sidebarPreferences";
import { SidebarProvider } from "../ui/sidebar";
import { SkillsPage } from "./SkillsPage";
import type { SkillsWorkbenchOverrides } from "./skillsWorkbenchOverrides";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_LINUX = EnvironmentId.make("env-linux");
const ENV_LEGACY = EnvironmentId.make("env-legacy");
const TAG_DCIM = TagId.make("tag-dcim");
const NOW = IsoDateTime.make("2026-12-20T00:00:00.000Z");

function makeClock(physicalMs: number, environmentId = ENV_MAC) {
  return { physicalMs, logical: 0, environmentId };
}

function makeDefinition(input: {
  readonly id: SkillId;
  readonly name: string;
  readonly description: string;
  readonly digest: string;
  readonly propagation?: SkillDefinition["propagation"]["value"];
  readonly environments?: SkillDefinition["scope"]["value"]["environments"];
  readonly tags?: SkillDefinition["scope"]["value"]["tags"];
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
        description: input.description,
        source: {
          kind: "skills",
          sourceId: "community",
          locator: "org/skills",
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
        updatedByEnvironmentId: ENV_MAC,
      },
    },
    propagation: { clock, value: input.propagation ?? { mode: "trusted-all" } },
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
  environmentId: EnvironmentId,
  digest: string,
  status: SkillInstallation["status"],
  localVersions: ReadonlyArray<string> = [digest],
): SkillInstallation {
  return {
    skillId,
    environmentId,
    installedDigest: digest,
    actualDigest: digest,
    availableUpstreamDigest: null,
    status,
    failureReason: null,
    failureDetail: null,
    localVersions: [...localVersions],
    cliExports: [
      {
        targetId: "directory:shared",
        directory: "/home/user/.agents/skills",
        entryName: "skill",
        exportedDigest: null,
        status: "disabled",
      },
    ],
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
      hasScripts: true,
      hasReferences: true,
      hasHooks: false,
      disableModelInvocation: true,
      userInvocable: true,
      nativeFeaturesRequired: [],
    },
    fileCount: 2,
    totalBytes: 512,
  };
}

function buildWorkbenchFixture(options?: {
  readonly includeConflict?: boolean;
  readonly includeLegacy?: boolean;
}) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  localStorage.removeItem(SIDEBAR_PREFERENCES_KEY);

  const actions = {
    updatePolicyOrScope: vi.fn(async () => AsyncResult.success({})),
    resolveConflict: vi.fn(async () => AsyncResult.success({})),
    setCliExport: vi.fn(async () => AsyncResult.success({})),
    readPackageFile: vi.fn(async () =>
      AsyncResult.success({
        skillId: SkillId.make("sk-dcim"),
        digest: "dig-dcim-2",
        file: "SKILL.md",
        directory: "/state/skills/versions/sk-dcim/dig-dcim-2",
        text: "# DCIM Triage\nCheck rack alarms first.",
        truncated: false,
        files: ["SKILL.md", "scripts/check.py"],
      }),
    ),
    mutate: vi.fn(async () => AsyncResult.success({})),
    inspect: vi.fn(async () => AsyncResult.success(null)),
    setBridgeOptIn: vi.fn(async () => AsyncResult.success({})),
    reconcileNow: vi.fn(async () => AsyncResult.success({})),
  };

  const dcimTag: TagEntity = {
    id: TAG_DCIM,
    name: "dcim",
    normalizedName: "dcim",
    color: "blue",
    sortOrder: 0,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_MAC,
    deletedAt: null,
    mergedIntoTagId: null,
  };

  const healthyId = SkillId.make("sk-healthy");
  const dcimId = SkillId.make("sk-dcim");
  const localId = SkillId.make("sk-local-only");

  const healthyDef = makeDefinition({
    id: healthyId,
    name: "alpha-healthy",
    description: "Healthy shared skill across all environments",
    digest: "dig-healthy-1",
  });
  const dcimDef = makeDefinition({
    id: dcimId,
    name: "dcim-triage",
    description: "DCIM alarm triage runbook",
    digest: "dig-dcim-2",
    tags: { mode: "selected", ids: [TAG_DCIM] },
  });
  const localDef = makeDefinition({
    id: localId,
    name: "local-secret-helper",
    description: "Local-only machine helper",
    digest: "dig-local-1",
    propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
  });

  const macState: SkillSyncedState = {
    environmentId: ENV_MAC,
    definitions: [healthyDef, dcimDef, localDef],
    installations: [
      makeInstallation(healthyId, ENV_MAC, "dig-healthy-1", "installed"),
      makeInstallation(
        dcimId,
        ENV_MAC,
        "dig-dcim-2",
        options?.includeConflict === false ? "installed" : "version-conflict",
        ["dig-dcim-2", "dig-dcim-1"],
      ),
      makeInstallation(localId, ENV_MAC, "dig-local-1", "installed"),
    ],
    releases: [
      makeRelease(healthyId, "alpha-healthy", "dig-healthy-1"),
      makeRelease(dcimId, "dcim-triage", "dig-dcim-2"),
      makeRelease(localId, "local-secret-helper", "dig-local-1"),
    ],
  };

  const linuxState: SkillSyncedState = {
    environmentId: ENV_LINUX,
    definitions: [healthyDef, dcimDef],
    installations: [
      makeInstallation(healthyId, ENV_LINUX, "dig-healthy-1", "installed"),
      makeInstallation(dcimId, ENV_LINUX, "dig-dcim-2", "installed"),
    ],
    releases: [
      makeRelease(healthyId, "alpha-healthy", "dig-healthy-1"),
      makeRelease(dcimId, "dcim-triage", "dig-dcim-2"),
    ],
  };

  const registry = deriveMergedSkillsRegistry([macState, linuxState], {
    legacyEnvironmentIds: options?.includeLegacy ? [ENV_LEGACY] : [],
  });
  const tagRegistry = deriveMergedTagRegistry([{ tags: [dcimTag], repositoryTags: [] }]);
  const bridgeStatus: SkillSyncBridgeStatus = {
    running: false,
    lastReconciledAt: NOW,
    activeTransfer: null,
    pendingEnvironmentIds: [],
    legacyEnvironmentIds: options?.includeLegacy ? [ENV_LEGACY] : [],
    lastError: null,
  };
  const legacySnapshot: SkillSnapshot = {
    sources: [
      {
        id: "community",
        label: "Git / HTTP",
        kind: "skills",
        enabled: true,
        executable: "",
        registry: "https://registry.npmjs.org",
      },
    ],
    skills: [],
    customTargets: [],
    targets: [
      {
        id: "directory:shared",
        label: "Shared skills",
        directory: "/home/user/.agents/skills",
        enabled: true,
      },
    ],
    operation: null,
    lastFailure: null,
    discovered: [
      {
        name: "unmanaged-local-tool",
        description: "Discovered local helper outside managed library",
        provider: "Shared skills",
        path: "/home/user/.agents/skills/unmanaged-local-tool/SKILL.md",
        external: false,
        targetIds: ["directory:shared"],
      },
    ],
  };

  const overrides: SkillsWorkbenchOverrides = {
    registry,
    tagRegistry,
    bridgeStatus,
    environments: [
      { environmentId: ENV_MAC, label: "MacBook Pro", connected: true },
      { environmentId: ENV_LINUX, label: "GM3Pro", connected: true },
    ],
    environmentLabels: new Map<EnvironmentId, string>([
      [ENV_MAC, "MacBook Pro"],
      [ENV_LINUX, "GM3Pro"],
      [ENV_LEGACY, "Legacy Box"],
    ]),
    actions: actions as unknown as NonNullable<SkillsWorkbenchOverrides["actions"]>,
    legacySnapshots: new Map<EnvironmentId, SkillSnapshot>([
      [ENV_MAC, legacySnapshot],
      [ENV_LINUX, legacySnapshot],
    ]),
    bridgeOptInByEnvironment: new Map<EnvironmentId, boolean>([
      [ENV_MAC, false],
      [ENV_LINUX, true],
    ]),
    permissions: {
      canManage: true,
      canUpdatePolicy: true,
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
      canReadPackageFile: true,
    },
  };

  return { overrides, actions, registry };
}

it("shows the sidebar skills shortcut with a warning indicator only when conflicts or failures exist", async () => {
  const conflictFixture = buildWorkbenchFixture({ includeConflict: true });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="w-72">
          <SidebarChromeFooter mergedSkillsRegistry={conflictFixture.registry} />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );

  const skillsButton = screen.getByRole("button", { name: "Skills" });
  await expect.element(skillsButton).toBeVisible();
  const skillsItem = screen.container.querySelector('[data-shortcut="skills"]');
  expect(skillsItem?.querySelector('[data-shortcut-indicator="warning"]')).not.toBeNull();

  const healthyFixture = buildWorkbenchFixture({ includeConflict: false });
  await screen.rerender(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="w-72">
          <SidebarChromeFooter mergedSkillsRegistry={healthyFixture.registry} />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  const healthySkillsItem = screen.container.querySelector('[data-shortcut="skills"]');
  expect(healthySkillsItem?.querySelector('[data-shortcut-indicator="warning"]')).toBeNull();
});

it("keeps healthy skills silent, highlights conflicts and local-only rows, blocks CLI export for tag-scoped skills, and drives drawer actions", async () => {
  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: true,
    includeLegacy: true,
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await expect
    .element(
      screen.getByText("Upgrade server on Legacy Box to enable cross-environment skill sync."),
    )
    .toBeVisible();
  const legacyLink = screen.getByRole("link", { name: "Open legacy settings" });
  await expect.element(legacyLink).toHaveAttribute("href", "/settings/skills");

  const healthyRow = screen.container.querySelector<HTMLElement>(
    '[data-skill-row="shared:sk-healthy"]',
  );
  expect(healthyRow?.dataset.skillBadge).toBe("healthy");
  expect(healthyRow?.querySelector('[data-slot="badge"]')).toBeNull();

  const conflictRow = screen.container.querySelector<HTMLElement>(
    '[data-skill-row="shared:sk-dcim"]',
  );
  expect(conflictRow?.dataset.skillBadge).toBe("version-conflict");
  await expect.element(screen.getByText("Version conflict")).toBeVisible();

  const localRow = screen.container.querySelector<HTMLElement>(
    '[data-skill-row="local:env-mac:sk-local-only"]',
  );
  expect(localRow?.dataset.skillBadge).toBe("local-only");

  await userEvent.click(conflictRow!);

  await userEvent.click(screen.getByRole("button", { name: "Selected environments" }));
  await userEvent.click(screen.getByRole("button", { name: "Save scope" }));
  expect(actions.updatePolicyOrScope).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: ENV_MAC,
      input: expect.objectContaining({
        skillId: SkillId.make("sk-dcim"),
        propagation: expect.objectContaining({ mode: "selected-environments" }),
      }),
    }),
  );

  await userEvent.click(screen.getByRole("tab", { name: "Environment Sync & CLI Export" }));
  await expect
    .element(
      screen
        .getByText(
          "CLI export is disabled for tag-scoped skills because external CLIs cannot enforce tag group isolation.",
        )
        .first(),
    )
    .toBeVisible();
  const disabledCliSwitch = screen.getByRole("switch", {
    name: "CLI export disabled on MacBook Pro",
  });
  await expect.element(disabledCliSwitch).toBeDisabled();

  await userEvent.click(screen.getByRole("button", { name: "Accept remote" }));
  expect(actions.resolveConflict).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      skillId: SkillId.make("sk-dcim"),
      resolution: { mode: "accept-remote" },
    },
  });

  await userEvent.click(screen.getByRole("tab", { name: "Content & Versions" }));
  expect(actions.readPackageFile).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      skillId: SkillId.make("sk-dcim"),
      digest: "dig-dcim-2",
      file: "SKILL.md",
    },
  });
  await expect.element(screen.getByText(/Check rack alarms first\./)).toBeVisible();
  await expect.element(screen.getByText("Manual invocation only")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Roll back" }));
  expect(actions.resolveConflict).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      skillId: SkillId.make("sk-dcim"),
      resolution: { mode: "rollback", digest: "dig-dcim-1" },
    },
  });
});

it("opens Manage submode with an explicit Back button and displays unmanaged local discoveries", async () => {
  const { overrides } = buildWorkbenchFixture({ includeConflict: false });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(screen.getByRole("button", { name: "Manage" }));
  const backButton = screen.getByRole("button", { name: "Back" });
  await expect.element(backButton).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Local discovery" }));
  await expect.element(screen.getByText("unmanaged-local-tool")).toBeVisible();

  await userEvent.click(backButton);
  await expect.element(screen.getByRole("tab", { name: "My Skills" })).toBeVisible();
});
