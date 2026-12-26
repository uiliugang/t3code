import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import {
  __setClientSettingsForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsPatch,
} from "../../hooks/useSettings";
import { initializeI18n } from "../../i18n/initializeI18n";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";
import { ToastProvider } from "../ui/toast";
import { pendingScopedWritesAtom } from "./scopedSettings";
import { useHasMeituanIntegrationEnvironment } from "./useAvailableSettingsSearchItems";

const environmentId = EnvironmentId.make("agents-scope-env");
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Desk",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace/agents",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: {},
});

const connectedEnvironment: EnvironmentPresentation = {
  environmentId,
  label: "Desk",
  pinned: false,
  displayUrl: "http://localhost:12345",
  relayManaged: false,
  entry: {
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Desk",
      httpBaseUrl: "http://localhost:12345",
      wsBaseUrl: "ws://localhost:12345/ws",
    }),
    profile: Option.none(),
    enabled: true,
  },
  connection: { phase: "connected", error: null, traceId: null },
  refusedRouteIds: [],
  serverConfig: config,
};

const offlineEnvironment: EnvironmentPresentation = {
  ...connectedEnvironment,
  connection: { phase: "offline", error: null, traceId: null },
  serverConfig: null,
};

const state = vi.hoisted(() => ({
  environments: [] as EnvironmentPresentation[],
}));

const projects: Project[] = [
  {
    id: ProjectId.make("agents-project"),
    environmentId,
    title: "Agents project",
    workspaceRoot: "/workspace/agents",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
];

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: state.environments,
    presentationById: new Map(state.environments.map((env) => [env.environmentId, env])),
  }),
  usePrimaryEnvironmentId: () => state.environments[0]?.environmentId ?? null,
  usePrimaryEnvironment: () => state.environments[0] ?? null,
  readEnvironment: (id: EnvironmentId) =>
    state.environments.find((env) => env.environmentId === id) ?? null,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set(state.environments.map((env) => env.environmentId)),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () =>
    new Map(
      state.environments.flatMap((env) =>
        env.serverConfig ? [[env.environmentId, env.serverConfig] as const] : [],
      ),
    ),
}));

import { DelegationProfilesSettings } from "./DelegationProfilesSettings";
import { SettingsScopeProvider, useSettingsScope } from "./SettingsScopeContext";
import { SETTINGS_DEVICE_ONLY_PATHS } from "./SettingsScopeSentence";
import { SINGLE_ENVIRONMENT_SETTINGS_PATHS } from "./settingsScopeAxis";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Desk",
});

async function resetClientSettings() {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  initializeI18n();
  await ensureClientSettingsHydrated();
  await persistClientSettingsPatch({ sideThreadOpenTarget: "panel" }, async () => {});
}

it("saves sideThreadOpenTarget on /settings/agents even when ?project= is in the URL", async () => {
  state.environments = [connectedEnvironment];
  await resetClientSettings();

  await using screen = await render(
    <ToastProvider timeout={0}>
      <SettingsScopeProvider
        singleEnvironment={SINGLE_ENVIRONMENT_SETTINGS_PATHS.has("/settings/agents")}
        deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has("/settings/agents")}
        search={{ project: group!.projectKey }}
        onChange={() => {}}
      >
        <DelegationProfilesSettings />
      </SettingsScopeProvider>
    </ToastProvider>,
    { router: "/settings/agents" },
  );

  await expect.element(screen.getByText("No agent profiles yet.")).toBeVisible();
  await screen.getByRole("combobox", { name: "Open subagents and side chats in" }).click();
  await page.getByRole("option", { name: "Main view", exact: true }).click();
  await vi.waitFor(() => expect(getClientSettings().sideThreadOpenTarget).toBe("main"));
  await expect.element(page.getByText("Setting not saved")).not.toBeInTheDocument();

  await screen
    .getByRole("button", {
      name: "Reset where subagents and side chats open to default",
    })
    .click();
  await vi.waitFor(() => expect(getClientSettings().sideThreadOpenTarget).toBe("panel"));
});

it("keeps agent profiles and local display settings usable when a stale ?project= is carried in", async () => {
  state.environments = [connectedEnvironment];
  await resetClientSettings();

  await using screen = await render(
    <ToastProvider timeout={0}>
      <SettingsScopeProvider
        singleEnvironment={SINGLE_ENVIRONMENT_SETTINGS_PATHS.has("/settings/agents")}
        deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has("/settings/agents")}
        search={{ project: "removed-project" }}
        onChange={() => {}}
      >
        <DelegationProfilesSettings />
      </SettingsScopeProvider>
    </ToastProvider>,
    { router: "/settings/agents" },
  );

  await expect.element(screen.getByText("No agent profiles yet.")).toBeVisible();
  await screen.getByRole("combobox", { name: "Open subagents and side chats in" }).click();
  await page.getByRole("option", { name: "Main view", exact: true }).click();
  await vi.waitFor(() => expect(getClientSettings().sideThreadOpenTarget).toBe("main"));
});

it("keeps subagent display settings editable when the environment is offline or absent", async () => {
  for (const environments of [[offlineEnvironment], []] as const) {
    state.environments = [...environments];
    await resetClientSettings();

    await using screen = await render(
      <ToastProvider timeout={0}>
        <SettingsScopeProvider
          singleEnvironment={SINGLE_ENVIRONMENT_SETTINGS_PATHS.has("/settings/agents")}
          deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has("/settings/agents")}
          search={environments.length > 0 ? { machine: environmentId } : {}}
          onChange={() => {}}
        >
          <DelegationProfilesSettings />
        </SettingsScopeProvider>
      </ToastProvider>,
      { router: "/settings/agents" },
    );

    await expect
      .element(screen.getByText("Connect an environment to manage agent profiles."))
      .toBeVisible();
    await screen.getByRole("combobox", { name: "Open subagents and side chats in" }).click();
    await page.getByRole("option", { name: "Main view", exact: true }).click();
    await vi.waitFor(() => expect(getClientSettings().sideThreadOpenTarget).toBe("main"));
  }
});

it("gates Meituan navigation by the active connected settings scope and pending writes", async () => {
  const remoteId = EnvironmentId.make("remote-meituan-env");
  const offlineId = EnvironmentId.make("offline-meituan-env");
  const withMeituan = (
    id: EnvironmentId,
    label: string,
    phase: "connected" | "offline",
    enabled: boolean,
  ): EnvironmentPresentation => ({
    ...connectedEnvironment,
    environmentId: id,
    label,
    connection: { phase, error: null, traceId: null },
    serverConfig: {
      ...config,
      environment: { ...config.environment, environmentId: id, label },
      settings: { ...config.settings, meituanIntegrationEnabled: enabled },
    },
  });

  const localDisabled = withMeituan(environmentId, "Desk", "connected", false);
  const remoteEnabled = withMeituan(remoteId, "Remote", "connected", true);
  const offlineEnabled = withMeituan(offlineId, "Offline", "offline", true);
  state.environments = [localDisabled, remoteEnabled, offlineEnabled];
  const Probe = () => (
    <output data-testid="meituan-nav">
      {useHasMeituanIntegrationEnvironment() ? "enabled" : "hidden"}
    </output>
  );

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
        <Probe />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
    { router: "/settings/labs" },
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("hidden");

  await screen.rerender(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider search={{ machine: offlineId }} onChange={() => {}}>
        <Probe />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("hidden");

  await screen.rerender(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider search={{ machine: remoteId }} onChange={() => {}}>
        <Probe />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("enabled");

  await screen.rerender(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider
        deviceOnly
        singleEnvironment
        search={{ machine: remoteId, project: "removed-project" }}
        onChange={() => {}}
      >
        <Probe />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("enabled");

  await screen.rerender(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider deviceOnly search={{ project: group!.projectKey }} onChange={() => {}}>
        <Probe />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("hidden");

  await screen.rerender(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
        <Probe />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("hidden");

  const save = {};
  using _pending = {
    [Symbol.dispose]: () => appAtomRegistry.set(pendingScopedWritesAtom, []),
  };
  appAtomRegistry.set(pendingScopedWritesAtom, [
    { save, environmentId, patch: { meituanIntegrationEnabled: true } },
  ]);
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("enabled");
  appAtomRegistry.set(pendingScopedWritesAtom, []);
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("hidden");

  await screen.rerender(
    <AppAtomRegistryProvider>
      <Probe />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("enabled");

  state.environments = [localDisabled, offlineEnabled];
  await screen.rerender(
    <AppAtomRegistryProvider>
      <Probe />
    </AppAtomRegistryProvider>,
  );
  await expect.element(screen.getByTestId("meituan-nav")).toHaveTextContent("hidden");
});

it("keeps /settings/access on all environments without snapping back to the primary environment", async () => {
  const remoteId = EnvironmentId.make("env-remote");
  const remoteEnvironment = {
    ...connectedEnvironment,
    environmentId: remoteId,
    label: "Remote",
  } as unknown as EnvironmentPresentation;
  state.environments = [connectedEnvironment, remoteEnvironment];
  await resetClientSettings();

  const AccessScopeProbe = () => {
    const { scope, search } = useSettingsScope();
    return <output data-testid="access-scope">{`${scope.kind}:${search.machine ?? "all"}`}</output>;
  };

  const renderAccess = (search: { machine?: string; project?: string }) => (
    <AppAtomRegistryProvider>
      <SettingsScopeProvider
        singleEnvironment={SINGLE_ENVIRONMENT_SETTINGS_PATHS.has("/settings/access")}
        deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has("/settings/access")}
        defaultToLocalEnvironment={false}
        search={search}
        onChange={() => {}}
      >
        <AccessScopeProbe />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>
  );

  await using screen = await render(renderAccess({}), { router: "/settings/access" });
  await expect.element(screen.getByTestId("access-scope")).toHaveTextContent("all:all");

  await screen.rerender(renderAccess({ machine: remoteId }));
  await expect
    .element(screen.getByTestId("access-scope"))
    .toHaveTextContent(`environment:${remoteId}`);

  // Simulates #all-clients replace navigation clearing ?machine= without calling selectScope.
  await screen.rerender(renderAccess({}));
  await expect.element(screen.getByTestId("access-scope")).toHaveTextContent("all:all");
});
