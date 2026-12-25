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
  type ManagedSkill,
  type SkillDefinition,
  type SkillInstallation,
  type SkillRelease,
  type SkillSnapshot,
  type SkillSyncedState,
  type TagEntity,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { SidebarChromeFooter } from "../sidebar/SidebarChrome";
import { SIDEBAR_PREFERENCES_KEY } from "../sidebar/sidebarPreferences";
import { SidebarProvider } from "../ui/sidebar";
import { SkillsPage } from "./SkillsPage";
import type { SkillsWorkbenchOverrides } from "./skillsWorkbenchOverrides";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_LINUX = EnvironmentId.make("env-linux");
const ENV_OFFLINE = EnvironmentId.make("env-offline");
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
  readonly managedSkills?: ReadonlyArray<ManagedSkill>;
  readonly linuxStatus?: SkillInstallation["status"];
  readonly propagation?: SkillDefinition["propagation"]["value"];
  readonly envScope?: SkillDefinition["scope"]["value"]["environments"];
  readonly permissions?: SkillsWorkbenchOverrides["permissions"];
}) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  localStorage.removeItem(SIDEBAR_PREFERENCES_KEY);

  const actions = {
    updatePolicyOrScope: vi.fn(async () => AsyncResult.success({})),
    resolveConflict: vi.fn(async () => AsyncResult.success({})),
    setCliExport: vi.fn(async () => AsyncResult.success({})),
    readPackageFile: vi.fn(
      async (
        _args?: {
          readonly environmentId: EnvironmentId;
          readonly input: {
            readonly skillId: SkillId;
            readonly digest?: string;
            readonly file?: string;
          };
        },
        _call?: { readonly signal?: AbortSignal },
      ) =>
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
    ...(options?.propagation !== undefined ? { propagation: options.propagation } : {}),
    ...(options?.envScope !== undefined ? { environments: options.envScope } : {}),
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
      makeInstallation(healthyId, ENV_LINUX, "dig-healthy-1", options?.linuxStatus ?? "installed"),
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
    skills: [...(options?.managedSkills ?? [])],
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
      [ENV_OFFLINE, "Offline Server"],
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
    permissions: options?.permissions ?? {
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
  expect(actions.readPackageFile).toHaveBeenCalledWith(
    {
      environmentId: ENV_MAC,
      input: {
        skillId: SkillId.make("sk-dcim"),
        digest: "dig-dcim-2",
        file: "SKILL.md",
      },
    },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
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

it("B1 & M4: Manage submode uses non-destructive unmanage for Stop managing, offers Restore original locations and destructive Uninstall, and shows legacy banner", async () => {
  const managedWithBackup: ManagedSkill = {
    id: "managed-sk-1",
    name: "team-lint",
    description: "Team lint workflow",
    sourceId: "community",
    sourceLabel: "Git / HTTP",
    locator: "org/skills",
    requestedSkill: "team-lint",
    policy: "automatic",
    status: "ready",
    activeDigest: "dig-lint-1",
    availableDigest: null,
    failure: null,
    checkedAt: NOW,
    bindings: [],
    versions: [],
    backups: [
      {
        original: "/home/user/.agents/skills/team-lint",
        backup: "/state/skills/backups/managed-sk-1/team-lint",
      },
    ],
  };

  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: false,
    includeLegacy: true,
    managedSkills: [managedWithBackup],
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

  await userEvent.click(screen.getByRole("button", { name: "Manage" }));
  const backButton = screen.getByRole("button", { name: "Back" });
  await expect.element(backButton).toBeVisible();

  // M4: legacy server upgrade banner & /settings/skills entry are visible in Manage submode.
  await expect
    .element(
      screen.getByText("Upgrade server on Legacy Box to enable cross-environment skill sync."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open legacy settings" }))
    .toHaveAttribute("href", "/settings/skills");

  await userEvent.click(screen.getByRole("button", { name: "Local discovery" }));
  await expect.element(screen.getByText("unmanaged-local-tool")).toBeVisible();
  await expect.element(screen.getByText("team-lint")).toBeVisible();

  // B1: Stop managing submits non-destructive `{ type: "unmanage", restore: false }`, NEVER `remove`.
  await userEvent.click(screen.getByRole("button", { name: "Stop managing" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(actions.mutate).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: { type: "unmanage", id: "managed-sk-1", restore: false },
  });

  // B1: Restore original locations submits `{ type: "unmanage", restore: true }`.
  await userEvent.click(screen.getByRole("button", { name: "Restore original locations" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(actions.mutate).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: { type: "unmanage", id: "managed-sk-1", restore: true },
  });

  // B1: Explicit destructive Uninstall submits `{ type: "remove" }`.
  await userEvent.click(screen.getByRole("button", { name: "Uninstall" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(actions.mutate).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: { type: "remove", id: "managed-sk-1" },
  });

  await userEvent.click(backButton);
  await expect.element(screen.getByRole("tab", { name: "My Skills" })).toBeVisible();
});

it("M2 & m2: blocks empty selected-environments allowlist, validates save-as-copy names, guards file-switch races, disables CLI export for not-in-scope, and shows offline allowlist chips", async () => {
  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: true,
    linuxStatus: "not-in-scope",
    propagation: { mode: "selected-environments", environmentIds: [ENV_MAC, ENV_OFFLINE] },
    envScope: { mode: "selected", ids: [ENV_MAC, ENV_OFFLINE] },
  });

  // Set up controlled deferred responses for file-switch race test.
  let resolveSlowScript:
    | ((value: ReturnType<typeof AsyncResult.success<ReadPackageFileMockValue>>) => void)
    | null = null;
  type ReadPackageFileMockValue = {
    skillId: SkillId;
    digest: string;
    file: string;
    directory: string;
    text: string;
    truncated: boolean;
    files: string[];
  };
  let scriptAbortSignal: AbortSignal | undefined;
  actions.readPackageFile.mockImplementation(
    async (
      args?: {
        readonly environmentId: EnvironmentId;
        readonly input: {
          readonly skillId: SkillId;
          readonly digest?: string;
          readonly file?: string;
        };
      },
      call?: { readonly signal?: AbortSignal },
    ) => {
      const requested = args?.input.file ?? "SKILL.md";
      if (requested === "scripts/check.py") {
        scriptAbortSignal = call?.signal;
        return new Promise((resolve) => {
          resolveSlowScript = resolve;
        });
      }
      return AsyncResult.success({
        skillId: SkillId.make("sk-dcim"),
        digest: "dig-dcim-2",
        file: requested,
        directory: "/state/skills/versions/sk-dcim/dig-dcim-2",
        text: requested === "SKILL.md" ? "# SKILL_MD_FRESH" : `# ${requested}`,
        truncated: false,
        files: ["SKILL.md", "scripts/check.py"],
      });
    },
  );

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  // Open alpha-healthy detail drawer (compact browser viewport opens it inside a Sheet).
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-healthy"]')!,
  );

  // m2: alpha-healthy displays saved offline environment chip.
  const offlinePropagationChip = page
    .getByRole("button", { name: "Offline Server (offline)" })
    .first();
  await expect.element(offlinePropagationChip).toBeVisible();
  await expect.element(offlinePropagationChip).toHaveAttribute("aria-pressed", "true");

  // M2: Unchecking all environments in selected-environments mode shows warning and disables Save scope.
  await userEvent.click(page.getByRole("button", { name: "MacBook Pro" }).first());
  await userEvent.click(offlinePropagationChip);
  await expect
    .element(
      page.getByText("Select at least one environment for selected-environments propagation."),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Save scope" })).toBeDisabled();

  // m2: On Sync tab for alpha-healthy, GM3Pro has status not-in-scope -> CLI export disabled with reason.
  await userEvent.click(page.getByRole("tab", { name: "Environment Sync & CLI Export" }));
  await expect
    .element(
      page.getByText(
        "CLI export is disabled because this skill is not in scope on this environment.",
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("switch", { name: "Export to Shared skills on GM3Pro" }))
    .toBeDisabled();

  // Close sheet if compact, then open conflicting skill dcim-triage to test M2 save-as-copy validation & file-switch race.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-dcim"]')!,
  );
  await userEvent.click(page.getByRole("tab", { name: "Environment Sync & CLI Export" }));
  await userEvent.click(page.getByRole("button", { name: "Save as copy" }));

  const nameInput = page.getByRole("textbox", { name: "Local copy name" });
  await expect.element(nameInput).toHaveValue("dcim-triage-local");

  // Invalid characters disable confirmation and show error.
  await userEvent.clear(nameInput);
  await userEvent.fill(nameInput, "../bad name");
  await expect
    .element(
      page.getByText(
        'Use 1–128 letters, digits, ".", "_", or "-", starting with a letter or digit.',
      ),
    )
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Create local copy" })).toBeDisabled();

  // Valid name submits `{ mode: "save-as-copy", newName }`.
  await userEvent.clear(nameInput);
  await userEvent.fill(nameInput, "dcim-triage-copy");
  await userEvent.click(page.getByRole("button", { name: "Create local copy" }));
  expect(actions.resolveConflict).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      skillId: SkillId.make("sk-dcim"),
      resolution: { mode: "save-as-copy", newName: "dcim-triage-copy" },
    },
  });

  // M2: File-switch race: slow scripts/check.py request aborted & late response must NOT overwrite SKILL.md.
  await userEvent.click(page.getByRole("tab", { name: "Content & Versions" }));
  await expect.element(page.getByText("# SKILL_MD_FRESH")).toBeVisible();

  await userEvent.click(page.getByRole("option", { name: "scripts/check.py" }));
  expect(resolveSlowScript).not.toBeNull();
  expect(scriptAbortSignal?.aborted).toBe(false);

  // Quickly switch back to SKILL.md before scripts/check.py resolves.
  await userEvent.click(page.getByRole("option", { name: "SKILL.md" }));
  expect(scriptAbortSignal?.aborted).toBe(true);
  await expect.element(page.getByText("# SKILL_MD_FRESH")).toBeVisible();

  // Resolve the stale scripts/check.py response late; preview must remain SKILL_MD_FRESH.
  resolveSlowScript!(
    AsyncResult.success({
      skillId: SkillId.make("sk-dcim"),
      digest: "dig-dcim-2",
      file: "scripts/check.py",
      directory: "/state/skills/versions/sk-dcim/dig-dcim-2",
      text: "# STALE_SCRIPT_SHOULD_NOT_WIN",
      truncated: false,
      files: ["SKILL.md", "scripts/check.py"],
    }),
  );
  await expect.element(page.getByText("# SKILL_MD_FRESH")).toBeVisible();
  expect(document.body.textContent).not.toContain("STALE_SCRIPT_SHOULD_NOT_WIN");
});

it("M3: aggregates write permissions across environments, keeps install target selector visible after load, and prefers writable skill holder for policy updates", async () => {
  // MacBook Pro is read-only; GM3Pro is writable.
  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: false,
    permissions: {
      canManageByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canUpdatePolicyByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
      canReadPackageFile: true,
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

  // Install button is enabled because GM3Pro has write permission even though MacBook Pro does not.
  const installButton = screen.getByRole("button", { name: "Install" });
  await expect.element(installButton).toBeEnabled();

  // Open alpha-healthy detail drawer and update scope -> targets writable GM3Pro, not read-only MacBook Pro.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-healthy"]')!,
  );
  await userEvent.click(page.getByRole("button", { name: "Selected environments" }));
  await userEvent.click(page.getByRole("button", { name: "Save scope" }));
  expect(actions.updatePolicyOrScope).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: ENV_LINUX,
      input: expect.objectContaining({ skillId: SkillId.make("sk-healthy") }),
    }),
  );

  // Close sheet if compact, then open Install modal -> keeps Target environment selector visible after load.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(installButton);
  const envSelect = page.getByRole("combobox", { name: "Target environment" });
  await expect.element(envSelect).toBeVisible();
  await expect.element(envSelect).toHaveTextContent("GM3Pro");

  // Fill location, then switch target environment to read-only MacBook Pro -> Install submit becomes disabled.
  await userEvent.fill(page.getByRole("textbox", { name: "Skill location" }), "owner/repo");
  await userEvent.click(envSelect);
  await userEvent.click(page.getByRole("option", { name: "MacBook Pro" }));
  await expect
    .element(
      page.getByText(
        "Provider management permission is required to install skills on MacBook Pro.",
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Install" }))
    .toBeDisabled();
});

it("M3 re-review: never routes policy writes or package previews to an environment lacking an active definition or materialized package", async () => {
  const macOnlySkillId = SkillId.make("sk-mac-only-metadata");
  const macOnlyDefinition: SkillDefinition = {
    id: macOnlySkillId,
    createdAt: NOW,
    createdByEnvironmentId: ENV_MAC,
    meta: {
      value: {
        name: "mac-only-skill",
        description: "Only synced on read-only MacBook Pro in metadata-only state",
        source: {
          kind: "skills",
          sourceId: "community",
          locator: "org/mac-only",
          requestedSkill: "",
        },
        policy: "manual",
      },
      clock: makeClock(40),
    },
    desiredRelease: {
      value: {
        digest: "dig-mac-only-1",
        changeKind: "manual",
        updatedByEnvironmentId: ENV_MAC,
      },
      clock: makeClock(40),
    },
    propagation: {
      value: { mode: "selected-environments", environmentIds: [ENV_MAC] },
      clock: makeClock(40),
    },
    scope: {
      value: { environments: { mode: "all" }, tags: { mode: "all" } },
      clock: makeClock(40),
    },
    deleted: { value: null, clock: makeClock(40) },
  };
  const macMetadataOnlyInstallation: SkillInstallation = {
    skillId: macOnlySkillId,
    environmentId: ENV_MAC,
    installedDigest: null,
    actualDigest: null,
    availableUpstreamDigest: null,
    status: "metadata-only",
    failureReason: null,
    failureDetail: null,
    localVersions: [],
    cliExports: [],
    lastSyncedAt: NOW,
  };
  // ENV_LINUX holds only a deleted tombstone, NOT an active definition.
  const linuxTombstoneDefinition: SkillDefinition = {
    ...macOnlyDefinition,
    deleted: { value: NOW, clock: makeClock(10, ENV_LINUX) },
  };

  const registry = deriveMergedSkillsRegistry([
    {
      environmentId: ENV_MAC,
      definitions: [macOnlyDefinition],
      installations: [macMetadataOnlyInstallation],
      releases: [],
    },
    {
      environmentId: ENV_LINUX,
      definitions: [linuxTombstoneDefinition],
      installations: [],
      releases: [],
    },
  ]);

  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: false,
    permissions: {
      canManageByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canUpdatePolicyByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canReadPackageFileByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={{ ...overrides, registry }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-mac-only-metadata"]')!,
  );

  // ENV_MAC is read-only and ENV_LINUX only has a tombstone -> Save scope must be disabled.
  await expect.element(page.getByRole("button", { name: "Save scope" })).toBeDisabled();
  expect(actions.updatePolicyOrScope).not.toHaveBeenCalled();

  // Content & Versions must show the unmaterialized empty state instead of querying ENV_LINUX.
  await userEvent.click(page.getByRole("tab", { name: "Content & Versions" }));
  await expect
    .element(page.getByText("No online environment holds a materialized package for preview."))
    .toBeVisible();
  expect(actions.readPackageFile).not.toHaveBeenCalled();
});

it("m3 & m4: preserves pending unknown tag chips on save, displays read-only origin for local-only skills, and lets shared skills pick local-only origin environment", async () => {
  const pendingTagId = TagId.make("tag-pending-remote");
  const {
    overrides,
    actions,
    registry: baseRegistry,
  } = buildWorkbenchFixture({
    includeConflict: false,
    propagation: { mode: "selected-environments", environmentIds: [ENV_MAC, ENV_OFFLINE] },
  });

  // Replace dcim-triage definition so its tag scope includes both a known tag and an unsynced tagId.
  const skDcimId = SkillId.make("sk-dcim");
  const dcimDefWithPending = makeDefinition({
    id: skDcimId,
    name: "dcim-triage",
    description: "DCIM alarm triage runbook",
    digest: "dig-dcim-2",
    tags: { mode: "selected", ids: [TAG_DCIM, pendingTagId] },
  });
  const healthyDef = baseRegistry.definitions.find(
    (definition) => definition.id === SkillId.make("sk-healthy"),
  )!;
  const localDef = baseRegistry.localOnlySkills[0]!.definition;

  const registry = deriveMergedSkillsRegistry([
    {
      environmentId: ENV_MAC,
      definitions: [healthyDef, dcimDefWithPending, localDef],
      installations: [
        makeInstallation(healthyDef.id, ENV_MAC, "dig-healthy-1", "installed"),
        makeInstallation(skDcimId, ENV_MAC, "dig-dcim-2", "installed"),
        makeInstallation(localDef.id, ENV_MAC, "dig-local-1", "installed"),
      ],
      releases: [
        makeRelease(healthyDef.id, "alpha-healthy", "dig-healthy-1"),
        makeRelease(skDcimId, "dcim-triage", "dig-dcim-2"),
        makeRelease(localDef.id, "local-secret-helper", "dig-local-1"),
      ],
    },
    {
      environmentId: ENV_LINUX,
      definitions: [healthyDef, dcimDefWithPending],
      installations: [
        makeInstallation(healthyDef.id, ENV_LINUX, "dig-healthy-1", "installed"),
        makeInstallation(skDcimId, ENV_LINUX, "dig-dcim-2", "installed"),
      ],
      releases: [
        makeRelease(healthyDef.id, "alpha-healthy", "dig-healthy-1"),
        makeRelease(skDcimId, "dcim-triage", "dig-dcim-2"),
      ],
    },
  ]);

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={{ ...overrides, registry }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  // m3: dcim-triage renders the unsynced tag chip and preserves it when saving propagation changes.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-dcim"]')!,
  );
  const pendingChip = page.getByRole("button", { name: `#${pendingTagId}` });
  await expect.element(pendingChip).toBeVisible();
  await expect.element(pendingChip).toHaveAttribute("aria-pressed", "true");

  // m4: switching shared dcim-triage to local-only renders origin environment radio chips and revocation hint.
  await userEvent.click(page.getByRole("button", { name: "Local only" }));
  await expect
    .element(
      page.getByText(
        "This skill will only remain on the selected environment; copies on other environments will be revoked.",
      ),
    )
    .toBeVisible();
  const macOriginRadio = page.getByRole("radio", { name: "MacBook Pro" });
  const linuxOriginRadio = page.getByRole("radio", { name: "GM3Pro" });
  await expect.element(macOriginRadio).toHaveAttribute("aria-checked", "true");
  await userEvent.click(linuxOriginRadio);
  await expect.element(linuxOriginRadio).toHaveAttribute("aria-checked", "true");

  await userEvent.click(page.getByRole("button", { name: "Save scope" }));
  expect(actions.updatePolicyOrScope).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: ENV_LINUX,
      input: expect.objectContaining({
        skillId: skDcimId,
        propagation: { mode: "local-only", originEnvironmentId: ENV_LINUX },
        scope: expect.objectContaining({
          tags: { mode: "selected", ids: [TAG_DCIM, pendingTagId] },
        }),
      }),
    }),
  );

  // m4: selecting an offline origin environment on a shared skill still submits via online writable primaryActionEnvId.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-healthy"]')!,
  );
  await userEvent.click(page.getByRole("button", { name: "Local only" }));
  const offlineOriginRadio = page.getByRole("radio", { name: "Offline Server (offline)" });
  await expect.element(offlineOriginRadio).toBeVisible();
  await userEvent.click(offlineOriginRadio);
  await userEvent.click(page.getByRole("button", { name: "Save scope" }));
  expect(actions.updatePolicyOrScope).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: ENV_MAC,
      input: expect.objectContaining({
        skillId: healthyDef.id,
        propagation: { mode: "local-only", originEnvironmentId: ENV_OFFLINE },
      }),
    }),
  );

  // m4: existing local-only skill displays its read-only origin environment instead of radio chips.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="local:env-mac:sk-local-only"]')!,
  );
  await expect.element(page.getByText("Origin environment: MacBook Pro")).toBeVisible();
  expect(document.querySelector('[role="radiogroup"]')).toBeNull();
});
