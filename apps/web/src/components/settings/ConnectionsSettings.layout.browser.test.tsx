import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type DesktopBridge,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import type { EnvironmentPresentation } from "../../state/environments";

const primaryId = EnvironmentId.make("gmac");

const mockEnvironment = {
  environmentId: primaryId,
  label: "Gmac",
  displayUrl: null,
  entry: {
    enabled: true,
    target: { _tag: "PrimaryConnectionTarget" },
  },
  connection: { phase: "connected" },
  serverConfig: {
    environment: {
      platform: { machine: "laptop" },
      capabilities: { peerLinks: true },
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      linkedEnvironmentsEnabled: true,
    },
  },
} as unknown as EnvironmentPresentation;

vi.mock(import("./SettingsScopeContext"), () => ({
  useSettingsScope: () =>
    ({
      search: {},
      selectScope: () => undefined,
      groups: [],
      singleEnvironment: true,
      scope: { kind: "environment", environmentIds: [primaryId] },
      connectedEnvironments: [mockEnvironment],
      environments: [mockEnvironment],
      targets: [],
    }) as never,
  useOptionalSettingsScope: () => null,
  SettingsScopeProvider: (() => null) as never,
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: [mockEnvironment] })) as never,
  usePrimaryEnvironmentId: () => primaryId,
  usePrimaryEnvironment: () => mockEnvironment,
  useEnvironment: () => mockEnvironment,
}));

vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  usePeerLinkHosts: () => [],
}));

vi.mock(import("./EnvironmentsMap"), () => ({
  EnvironmentsMap: () => <div data-testid="environments-map" />,
}));

vi.mock(import("./AddEnvironmentDialog"), () => ({
  AddEnvironmentDialog: (() => null) as never,
}));

vi.mock(import("./LoadBalancingSettings"), () => ({
  LoadBalancingSettings: () => null,
}));

vi.mock(import("./PullRequestRoutingSettings"), () => ({
  PullRequestRoutingSettings: () => null,
}));

vi.mock(import("./SavedEnvironmentRows"), () => ({
  CloudLinkRow: () => null,
  CloudRemoteEnvironmentRows: () => null,
  LocalEnvironmentMcpUrlRow: () => null,
  SavedBackendListRow: (() => null) as never,
}));

vi.mock(import("../clerk/RemoveT3ConnectEnvironmentDialog"), () => ({
  RemoveT3ConnectEnvironmentDialog: (() => null) as never,
}));

import { ConnectionsSettings } from "./ConnectionsSettings";

function withDesktopBridge(bridge: DesktopBridge | undefined): Disposable {
  const previous = window.desktopBridge;
  if (bridge === undefined) {
    delete window.desktopBridge;
  } else {
    window.desktopBridge = bridge;
  }
  return {
    [Symbol.dispose]() {
      if (previous === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previous;
      }
    },
  };
}

it("groups Local environment and Enable linked environments together under This app above Environments on desktop", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  using _bridge = withDesktopBridge({
    getLocalEnvironmentEnabled: () => true,
    setLocalEnvironmentEnabled: async () => undefined,
  } as unknown as DesktopBridge);

  await using screen = await render(<ConnectionsSettings view="environments" />, {
    router: "/settings/connections",
  });

  const thisAppSection = document.getElementById("this-app");
  const environmentsSection = document.getElementById("remote-environments");
  const localRow = document.getElementById("local-environment");
  const linkedRow = document.getElementById("linked-environments-beta");

  expect(thisAppSection).not.toBeNull();
  expect(environmentsSection).not.toBeNull();
  expect(localRow).not.toBeNull();
  expect(linkedRow).not.toBeNull();
  expect(document.getElementById("linked-environment-settings")).toBeNull();

  // Both switches share the same SettingsGroup card inside #this-app.
  const group = thisAppSection!.querySelector('[data-slot="settings-group"]');
  expect(group).not.toBeNull();
  expect(localRow!.parentElement).toBe(group);
  expect(linkedRow!.parentElement).toBe(group);
  expect(localRow!.compareDocumentPosition(linkedRow!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
    0,
  );
  // The combined section appears above the Environments section.
  expect(
    thisAppSection!.compareDocumentPosition(environmentsSection!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);

  await expect.element(screen.getByRole("heading", { name: "This app" })).toBeVisible();
  await expect.element(screen.getByRole("switch", { name: "Local environment" })).toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Enable linked environments" }))
    .toBeVisible();
});

it("renders Enable linked environments above Environments without This app when desktop local toggle is unavailable", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  using _bridge = withDesktopBridge(undefined);

  await using screen = await render(<ConnectionsSettings view="environments" />, {
    router: "/settings/connections",
  });

  const linkedSection = document.getElementById("linked-environment-settings");
  const environmentsSection = document.getElementById("remote-environments");
  const linkedRow = document.getElementById("linked-environments-beta");

  expect(document.getElementById("this-app")).toBeNull();
  expect(document.getElementById("local-environment")).toBeNull();
  expect(linkedSection).not.toBeNull();
  expect(environmentsSection).not.toBeNull();
  expect(linkedRow).not.toBeNull();
  expect(linkedSection!.contains(linkedRow!)).toBe(true);
  expect(
    linkedSection!.compareDocumentPosition(environmentsSection!) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);

  await expect
    .element(screen.getByRole("heading", { name: "Linking between environments" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Enable linked environments" }))
    .toBeVisible();
});
