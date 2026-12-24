import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AsyncResult } from "effect/reactivity";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { toastManager } from "../ui/toast";
import { CloudSandboxSettings } from "./CloudSandboxSettings";

const connectMocks = vi.hoisted(() => ({
  connectSshEnvironment: vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- records the connection target and guards passed from settings.
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: connectMocks.connectSshEnvironment as never,
}));

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- pins the test locale to English.
vi.mock(import("../../hooks/useUiTranslation"), async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

it("unlocks server setup only after confirming a reset of unreadable credentials", async () => {
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockRejectedValue(new Error("unreadable credentials")),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn().mockResolvedValue(undefined),
  };
  await using screen = await render(
    <>
      <CloudSandboxSettings bridge={bridge} initiallyOpen />
      <ConfirmDialogHost />
    </>,
  );
  const reset = screen.getByRole("button", { name: "Reset credentials" });
  const add = screen.getByRole("button", { name: "Add server" });
  const dialog = page.getByRole("alertdialog");
  await expect.element(add).toBeDisabled();
  await userEvent.click(reset);
  await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await expect.element(reset).toBeEnabled();
  expect(bridge.resetCloudSandboxConfig).not.toHaveBeenCalled();

  await userEvent.click(reset);
  await userEvent.click(dialog.getByRole("button", { name: "Confirm" }));
  await expect.element(add).toBeEnabled();
  await expect
    .element(screen.getByText("Could not read the Cloud Sandbox credential."))
    .not.toBeInTheDocument();
});

it("requires a password for a different endpoint but accepts an equivalent address", async () => {
  const config = { hostname: "sandbox.example.test", port: 22 };
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Edit server" }));
  const host = screen.getByRole("textbox", { name: "SSH host" });
  const save = screen.getByRole("button", { name: "Save configuration" });
  await userEvent.fill(host, "sandbox.example.test:2222");
  await userEvent.click(save);
  await expect.element(screen.getByText("Enter a password for this SSH host.")).toBeVisible();
  expect(bridge.saveCloudSandboxConfig).not.toHaveBeenCalled();

  await userEvent.fill(host, "SANDBOX.example.test:22");
  await userEvent.click(save);
  await expect.element(screen.getByText("Configuration saved")).toBeVisible();
});

it("toggles automatic credential matching without removing saved servers", async () => {
  let enabled = true;
  const bridge = {
    cloudSandboxEnabled: vi.fn(async (value?: boolean) => (enabled = value ?? enabled)),
    getCloudSandboxConfig: vi
      .fn()
      .mockResolvedValue([{ hostname: "sandbox.example.test", port: 22 }]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  const toggle = screen.getByRole("switch", { name: "Enable Cloud Sandbox" });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  await expect.element(toggle).not.toBeChecked();
  await expect.element(screen.getByText("Disabled", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Edit server" })).toBeEnabled();
  await userEvent.click(toggle);
  await expect.element(toggle).toBeChecked();
  expect(bridge.cloudSandboxEnabled.mock.calls).toEqual([[], [false], [true]]);
  expect(bridge.clearCloudSandboxConfig).not.toHaveBeenCalled();
  expect(bridge.resetCloudSandboxConfig).not.toHaveBeenCalled();
});

it("lists managed passwordless hosts and upgrades encrypted-password hosts to key auth", async () => {
  const passwordConfig = { hostname: "192.0.2.11", port: 8089 };
  const managedHost = {
    alias: "dev-workspace",
    hostname: "192.0.2.10",
    port: 8089,
    username: "root",
    identityFile: "~/.ssh/id_rsa",
    managed: true,
  };
  let savedConfigs = [passwordConfig];
  let managed = [managedHost];
  const promoteCloudSandboxHost = vi.fn(async () => {
    savedConfigs = [];
    managed = [
      managedHost,
      {
        alias: "192.0.2.11",
        hostname: "192.0.2.11",
        port: 8089,
        username: "root",
        identityFile: "~/.ssh/id_rsa",
        managed: true,
      },
    ];
    return {
      status: "added" as const,
      identity: {
        path: "/home/alice/.ssh/id_rsa",
        displayPath: "~/.ssh/id_rsa",
        keyType: "RSA",
        bits: 3072,
      },
      remoteHostname: "ide-bj-2",
      verifiedBatchMode: true,
      configAlias: "192.0.2.11",
      configWarning: null,
    };
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn(async () => savedConfigs),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    listManagedSshConfigHosts: vi.fn(async () => managed),
    upsertSshConfigHost: vi.fn(),
    removeSshConfigHost: vi.fn(),
    promoteCloudSandboxHost,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await expect.element(screen.getByText("dev-workspace")).toBeVisible();
  await expect.element(screen.getByText("root@192.0.2.11:8089")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Upgrade to key" }));
  await vi.waitFor(() =>
    expect(promoteCloudSandboxHost).toHaveBeenCalledWith({
      target: passwordConfig,
      writeSshConfig: true,
      removeStoredPassword: true,
    }),
  );
  await expect.element(screen.getByText("Encrypted password")).not.toBeInTheDocument();
});

it("auto-probes a new SSH host after debounce and fills unlocked suggestions", async () => {
  const probeSshTarget = vi.fn().mockResolvedValue({
    host: "192.0.2.10",
    port: 8089,
    kind: "cloud-ide",
    banner: "SSH-2.0-OpenSSH_7.9",
    closedOnPort22: true,
    suggestedUsername: "root",
    systemUsername: "alice",
    hostKeyStatus: "matched",
    knownHostsPattern: "[192.0.2.10]:8089",
    existingFingerprints: [],
    scannedFingerprints: [],
    localIdentity: null,
    pubkeyAuthReady: false,
    sshConfigAlias: null,
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  const addButton = screen.getByRole("button", { name: "Add server" });
  await expect.element(addButton).toBeEnabled();
  await userEvent.click(addButton);
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({
      host: "192.0.2.10",
      port: null,
      username: null,
    }),
  );
  await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("root");
  await expect.element(screen.getByRole("textbox", { name: "Port" })).toHaveValue("8089");
});

it("updates the independent port when editing an encrypted-password host", async () => {
  const config = {
    hostname: "sandbox.example.test",
    port: 22,
    username: "root",
    alias: "dev-workspace",
  };
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn().mockResolvedValue([{ ...config, port: 2222 }]),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Edit server" }));
  expect(screen.getByRole("textbox", { name: "SSH host" })).toHaveValue("sandbox.example.test");
  await userEvent.fill(screen.getByRole("textbox", { name: "Port" }), "2222");
  await userEvent.fill(screen.getByRole("textbox", { name: "Username" }), "");
  await userEvent.fill(screen.getByRole("textbox", { name: "Alias (optional)" }), "");
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "secret-password");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await vi.waitFor(() =>
    expect(bridge.saveCloudSandboxConfig).toHaveBeenCalledWith({
      host: "sandbox.example.test",
      port: 2222,
      username: null,
      alias: null,
      previous: config,
      password: "secret-password",
    }),
  );
});

it("strips an inline host:port when saving the independent port field", async () => {
  const config = { hostname: "sandbox.example.test", port: 22 };
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn().mockResolvedValue([{ hostname: "192.0.2.10", port: 2222 }]),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Edit server" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "SSH host" }), "192.0.2.10:2222");
  await userEvent.tab();
  await expect.element(screen.getByRole("textbox", { name: "Port" })).toHaveValue("2222");
  await expect.element(screen.getByRole("textbox", { name: "SSH host" })).toHaveValue("192.0.2.10");
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "secret-password");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await vi.waitFor(() =>
    expect(bridge.saveCloudSandboxConfig).toHaveBeenCalledWith({
      host: "192.0.2.10",
      port: 2222,
      username: null,
      alias: null,
      previous: config,
      password: "secret-password",
    }),
  );
});

it("renames a managed host with a single upsert carrying the previous alias", async () => {
  const managedHost = {
    alias: "old-name",
    hostname: "192.0.2.10",
    port: 8089,
    username: "root",
    identityFile: "/home/alice/.ssh/id_ed25519",
    managed: true,
  };
  const upsertSshConfigHost = vi
    .fn()
    .mockRejectedValueOnce(new Error('An unmanaged Host "new-name" entry already exists'))
    .mockResolvedValueOnce({ alias: "new-name", warning: null });
  const removeSshConfigHost = vi.fn().mockResolvedValue(undefined);
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    listManagedSshConfigHosts: vi.fn().mockResolvedValue([managedHost]),
    upsertSshConfigHost,
    removeSshConfigHost,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await expect.element(screen.getByText("old-name")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Alias (optional)" }), "new-name");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await expect.element(screen.getByText(/already exists/)).toBeVisible();
  expect(upsertSshConfigHost).toHaveBeenCalledTimes(1);
  expect(removeSshConfigHost).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await vi.waitFor(() => expect(upsertSshConfigHost).toHaveBeenCalledTimes(2));
  expect(upsertSshConfigHost.mock.calls[1]![0]).toMatchObject({
    alias: "new-name",
    previousAlias: "old-name",
  });
  expect(removeSshConfigHost).not.toHaveBeenCalled();
});

it("rejects an invalid independent port instead of silently using 22", async () => {
  const config = { hostname: "sandbox.example.test", port: 22 };
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Edit server" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Port" }), "70000");
  await expect.element(screen.getByText("SSH port must be between 1 and 65535.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  expect(bridge.saveCloudSandboxConfig).not.toHaveBeenCalled();
  await userEvent.fill(screen.getByRole("textbox", { name: "Port" }), "22");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await vi.waitFor(() =>
    expect(bridge.saveCloudSandboxConfig).toHaveBeenCalledWith(
      expect.objectContaining({ host: "sandbox.example.test", port: 22 }),
    ),
  );
});

it("re-probes the complete target after a port change and clears the old probe result", async () => {
  const probeSshTarget = vi.fn((input: { readonly port?: number | null }) => {
    if (input.port === 2222) return new Promise<never>(() => {});
    return Promise.resolve({
      host: "192.0.2.10",
      port: 8089,
      kind: "standard" as const,
      banner: "SSH-2.0-OpenSSH_8.0",
      closedOnPort22: false,
      suggestedUsername: null,
      systemUsername: "alice",
      hostKeyStatus: "matched" as const,
      knownHostsPattern: "[192.0.2.10]:8089",
      existingFingerprints: [],
      scannedFingerprints: [],
      localIdentity: null,
      pubkeyAuthReady: true,
      sshConfigAlias: null,
    });
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
    installSshPublicKey: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({
      host: "192.0.2.10",
      port: null,
      username: null,
    }),
  );
  await expect.element(screen.getByRole("textbox", { name: "Port" })).toHaveValue("8089");
  await expect.element(screen.getByRole("textbox", { name: /password/iu })).not.toBeInTheDocument();
  await userEvent.fill(screen.getByRole("textbox", { name: "Port" }), "2222");
  await expect.element(screen.getByRole("textbox", { name: /password/iu })).toBeVisible();
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({
      host: "192.0.2.10",
      port: 2222,
      username: null,
    }),
  );
});

it("warns when key installation succeeds but passwordless verification fails", async () => {
  const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("test-toast");
  const probeSshTarget = vi.fn().mockResolvedValue({
    host: "192.0.2.10",
    port: 8089,
    kind: "cloud-ide" as const,
    banner: "SSH-2.0-OpenSSH_7.9",
    closedOnPort22: true,
    suggestedUsername: "root",
    systemUsername: "alice",
    hostKeyStatus: "matched" as const,
    knownHostsPattern: "[192.0.2.10]:8089",
    existingFingerprints: [],
    scannedFingerprints: [],
    localIdentity: null,
    pubkeyAuthReady: false,
    sshConfigAlias: null,
  });
  const installSshPublicKey = vi.fn().mockResolvedValue({
    status: "added" as const,
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: false,
    configAlias: null,
    configWarning: null,
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
    installSshPublicKey,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("root");
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "workspace-token");
  await userEvent.click(screen.getByRole("button", { name: "Install key and save" }));
  await vi.waitFor(() => expect(installSshPublicKey).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: "Passwordless SSH verification failed",
      }),
    ),
  );
  expect(toastAdd).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "success", title: "Upgraded to passwordless SSH" }),
  );
  await expect.element(screen.getByText("Configuration saved")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Install key and save" })).toBeVisible();
  toastAdd.mockRestore();
});

it("keeps the encrypted password and warns when promotion verification fails", async () => {
  const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("test-toast");
  const config = { hostname: "192.0.2.11", port: 8089, username: "root" };
  const promoteCloudSandboxHost = vi.fn().mockResolvedValue({
    status: "added" as const,
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: false,
    configAlias: "192.0.2.11",
    configWarning: null,
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    promoteCloudSandboxHost,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Upgrade to key" }));
  await vi.waitFor(() => expect(promoteCloudSandboxHost).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: "Passwordless SSH verification failed",
      }),
    ),
  );
  expect(toastAdd).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "success", title: "Upgraded to passwordless SSH" }),
  );
  await expect.element(screen.getByText("Encrypted password")).toBeVisible();
  toastAdd.mockRestore();
});

it("edits and saves an existing IPv6 credential", async () => {
  const config = { hostname: "::1", port: 8089, username: "alice", alias: "v6" };
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Edit server" }));
  await expect.element(screen.getByRole("textbox", { name: "SSH host" })).toHaveValue("::1");
  await expect.element(screen.getByRole("textbox", { name: "Port" })).toHaveValue("8089");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await vi.waitFor(() =>
    expect(bridge.saveCloudSandboxConfig).toHaveBeenCalledWith({
      host: "::1",
      port: 8089,
      username: "alice",
      alias: "v6",
      previous: config,
    }),
  );
});

it("requires a new password when editing a stored credential changes the username", async () => {
  const config = { hostname: "192.0.2.30", port: 8089, username: "root" };
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn().mockResolvedValue([{ ...config, username: "alice" }]),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Edit server" }));
  await userEvent.fill(screen.getByRole("textbox", { name: "Username" }), "alice");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await expect.element(screen.getByText("Enter a password for this SSH host.")).toBeVisible();
  expect(bridge.saveCloudSandboxConfig).not.toHaveBeenCalled();
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "alice-token");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await vi.waitFor(() =>
    expect(bridge.saveCloudSandboxConfig).toHaveBeenCalledWith(
      expect.objectContaining({ username: "alice", password: "alice-token" }),
    ),
  );
});

it("keeps typed inline host:port text until blur and lets a manually edited port win", async () => {
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn().mockResolvedValue([{ hostname: "192.0.2.10", port: 2222 }]),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  const host = screen.getByRole("textbox", { name: "SSH host" });
  const port = screen.getByRole("textbox", { name: "Port" });
  await userEvent.type(host, "192.0.2.10:2222");
  await expect.element(host).toHaveValue("192.0.2.10:2222");
  await expect.element(port).toHaveValue("");
  await userEvent.tab();
  await expect.element(host).toHaveValue("192.0.2.10");
  await expect.element(port).toHaveValue("2222");

  await userEvent.fill(port, "2200");
  await userEvent.fill(host, "192.0.2.10:2222");
  await userEvent.tab();
  await expect.element(host).toHaveValue("192.0.2.10");
  await expect.element(port).toHaveValue("2200");
  await userEvent.click(screen.getByRole("button", { name: "Save configuration" }));
  await expect.element(screen.getByText("Enter a password for this SSH host.")).toBeVisible();
});

it("pauses probing and clears the probe result while the independent port is invalid", async () => {
  const probeSshTarget = vi.fn().mockResolvedValue({
    host: "192.0.2.10",
    port: 8089,
    kind: "cloud-ide" as const,
    banner: "SSH-2.0-OpenSSH_7.9",
    closedOnPort22: true,
    suggestedUsername: "root",
    systemUsername: "alice",
    hostKeyStatus: "matched" as const,
    knownHostsPattern: "[192.0.2.10]:8089",
    existingFingerprints: [],
    scannedFingerprints: [],
    localIdentity: null,
    pubkeyAuthReady: false,
    sshConfigAlias: null,
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalledTimes(1));
  await expect
    .element(screen.getByText("Cloud IDE detected (8089) · Host key trusted."))
    .toBeVisible();
  const callsBefore = probeSshTarget.mock.calls.length;
  await userEvent.fill(screen.getByRole("textbox", { name: "Port" }), "70000");
  await expect.element(screen.getByText("SSH port must be between 1 and 65535.")).toBeVisible();
  await expect
    .element(screen.getByText("Cloud IDE detected (8089) · Host key trusted."))
    .not.toBeInTheDocument();
  using _timers = fakeTimers();
  await act(() => vi.advanceTimersByTime(450));
  expect(probeSshTarget).toHaveBeenCalledTimes(callsBefore);
});

it("clears old passwords and auto-derived fields when host, port, or username changes", async () => {
  const probeSshTarget = vi.fn((input: { readonly host: string }) => {
    if (input.host !== "192.0.2.10") return new Promise<never>(() => {});
    return Promise.resolve({
      host: "192.0.2.10",
      port: 8089,
      kind: "cloud-ide" as const,
      banner: "SSH-2.0-OpenSSH_7.9",
      closedOnPort22: true,
      suggestedUsername: "root",
      systemUsername: "alice",
      hostKeyStatus: "matched" as const,
      knownHostsPattern: "[192.0.2.10]:8089",
      existingFingerprints: [],
      scannedFingerprints: [],
      localIdentity: null,
      pubkeyAuthReady: false,
      sshConfigAlias: "old-alias",
    });
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("root");
  await expect.element(screen.getByRole("textbox", { name: "Port" })).toHaveValue("8089");
  await expect
    .element(screen.getByRole("textbox", { name: "Alias (optional)" }))
    .toHaveValue("old-alias");
  const host = screen.getByPlaceholder("192.0.2.10");
  const username = screen.getByRole("textbox", { name: "Username" });
  const port = screen.getByRole("textbox", { name: "Port" });
  const alias = screen.getByRole("textbox", { name: "Alias (optional)" });
  const password = screen.getByRole("textbox", { name: /password/iu });

  await userEvent.fill(password, "first-secret");
  await userEvent.fill(host, "192.0.2.20");
  await expect.element(password).toHaveValue("");
  await expect.element(username).toHaveValue("");
  await expect.element(port).toHaveValue("");
  await expect.element(alias).toHaveValue("");

  await userEvent.fill(host, "192.0.2.10");
  await expect.element(username).toHaveValue("root");
  await expect.element(port).toHaveValue("8089");
  await userEvent.fill(password, "second-secret");
  await userEvent.fill(username, "alice");
  await expect.element(password).toHaveValue("");
  await userEvent.fill(password, "third-secret");
  await userEvent.fill(port, "2222");
  await expect.element(password).toHaveValue("");
});

it("retains the encrypted password and warns when promotion config is shadowed", async () => {
  const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("test-toast");
  const config = { hostname: "192.0.2.11", port: 8089, username: "root" };
  const promoteCloudSandboxHost = vi.fn().mockResolvedValue({
    status: "added" as const,
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: true,
    configAlias: "192.0.2.11",
    configWarning: null,
    configWarningCode: "config-shadowed",
    configWarningDetails: { hostname: "192.0.2.99", port: 22, user: "override" },
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([config]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    promoteCloudSandboxHost,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Upgrade to key" }));
  await vi.waitFor(() => expect(promoteCloudSandboxHost).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: "SSH config notice",
        description: expect.stringContaining("saved encrypted password was kept"),
      }),
    ),
  );
  expect(toastAdd).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "success", title: "Upgraded to passwordless SSH" }),
  );
  await expect.element(screen.getByText("Encrypted password")).toBeVisible();
  toastAdd.mockRestore();
});

it("ignores a stale trust completion from a previous host while the new host is pending", async () => {
  let resolveFirst!: () => void;
  let resolveSecond!: () => void;
  const firstTrust = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });
  const secondTrust = new Promise<void>((resolve) => {
    resolveSecond = resolve;
  });
  const probeSshTarget = vi.fn((input: { readonly host: string }) =>
    Promise.resolve({
      host: input.host,
      port: 22,
      kind: "standard" as const,
      banner: "SSH-2.0-OpenSSH_8.0",
      closedOnPort22: false,
      suggestedUsername: "root",
      systemUsername: "alice",
      hostKeyStatus: "missing" as const,
      knownHostsPattern: input.host,
      existingFingerprints: [],
      scannedFingerprints: [{ keyType: "ED25519", fingerprint: `SHA256:${input.host}`, bits: 256 }],
      localIdentity: null,
      pubkeyAuthReady: false,
      sshConfigAlias: null,
    }),
  );
  const trustSshHostKey = vi.fn((input: { readonly host: string }) =>
    input.host === "192.0.2.10" ? firstTrust : secondTrust,
  );
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
    trustSshHostKey,
    installSshPublicKey: vi.fn(),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  const host = screen.getByPlaceholder("192.0.2.10");
  await userEvent.fill(host, "192.0.2.10");
  const firstPanel = screen.getByRole("region", { name: "Verify SSH host key" });
  await expect.element(firstPanel).toBeVisible();
  await userEvent.click(firstPanel.getByRole("button", { name: "Trust and continue" }));
  await expect.element(firstPanel.getByRole("button", { name: "Saving…" })).toBeDisabled();

  await userEvent.fill(host, "192.0.2.20");
  await expect.element(screen.getByText("SHA256:192.0.2.20")).toBeVisible();
  const secondPanel = screen.getByRole("region", { name: "Verify SSH host key" });
  await userEvent.click(secondPanel.getByRole("button", { name: "Trust and continue" }));
  const secondSaving = secondPanel.getByRole("button", { name: "Saving…" });
  await expect.element(secondSaving).toBeDisabled();

  await act(async () => {
    resolveFirst();
  });
  await expect.element(secondSaving).toBeDisabled();

  resolveSecond();
  await vi.waitFor(() => expect(trustSshHostKey).toHaveBeenCalledTimes(2));
});

it("binds connect requests to the managed host endpoint and disables sandbox passwords", async () => {
  connectMocks.connectSshEnvironment.mockReset();
  connectMocks.connectSshEnvironment.mockResolvedValue(AsyncResult.success(undefined));
  const managedHost = {
    alias: "dev-box",
    hostname: "192.0.2.10",
    port: 8089,
    username: "root",
    identityFile: null,
    managed: true,
  };
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    listManagedSshConfigHosts: vi.fn().mockResolvedValue([managedHost]),
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  const connect = screen.getByRole("button", { name: "Connect" });
  await expect.element(connect).toBeEnabled();
  await userEvent.click(connect);
  await vi.waitFor(() =>
    expect(connectMocks.connectSshEnvironment).toHaveBeenCalledWith({
      target: {
        alias: "dev-box",
        hostname: "192.0.2.10",
        port: 8089,
        username: "root",
      },
      label: "",
      expectedHostname: "192.0.2.10",
      disableCloudSandboxPassword: true,
    }),
  );
});

it("passes the original host alias when installing a key without writing SSH config", async () => {
  const probeSshTarget = vi.fn().mockResolvedValue({
    host: "192.0.2.10",
    port: 8089,
    kind: "cloud-ide" as const,
    banner: "SSH-2.0-OpenSSH_7.9",
    closedOnPort22: true,
    suggestedUsername: "root",
    systemUsername: "alice",
    hostKeyStatus: "matched" as const,
    knownHostsPattern: "[192.0.2.10]:8089",
    existingFingerprints: [],
    scannedFingerprints: [],
    localIdentity: null,
    pubkeyAuthReady: false,
    sshConfigAlias: null,
  });
  const installSshPublicKey = vi
    .fn()
    .mockRejectedValue(
      new Error(
        'Public key installation is not supported for SSH config proxy host "dev-alias". Connect through your SSH config alias instead.',
      ),
    );
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
    installSshPublicKey,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "dev-alias");
  await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("root");
  await userEvent.click(screen.getByRole("checkbox", { name: /Save to/ }));
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "workspace-token");
  await userEvent.click(screen.getByRole("button", { name: "Install key and save" }));
  await vi.waitFor(() =>
    expect(installSshPublicKey).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "192.0.2.10",
        port: 8089,
        username: "root",
        password: "workspace-token",
        writeSshConfig: false,
        alias: null,
        connectionAlias: "dev-alias",
      }),
    ),
  );
  await expect.element(screen.getByText(/proxy/u)).toBeVisible();
});

it("keeps key installation blocked after cancelling host-key confirmation until re-probe", async () => {
  const scanned = [{ keyType: "ED25519", fingerprint: "SHA256:new-key", bits: 256 }];
  const baseProbe = {
    host: "192.0.2.10",
    port: 8089,
    kind: "cloud-ide" as const,
    banner: "SSH-2.0-OpenSSH_7.9",
    closedOnPort22: true,
    suggestedUsername: "root",
    systemUsername: "alice",
    knownHostsPattern: "[192.0.2.10]:8089",
    localIdentity: null,
    pubkeyAuthReady: false,
    sshConfigAlias: null,
  };
  const missing = {
    ...baseProbe,
    hostKeyStatus: "missing" as const,
    existingFingerprints: [],
    scannedFingerprints: scanned,
  };
  const matched = {
    ...baseProbe,
    hostKeyStatus: "matched" as const,
    existingFingerprints: scanned,
    scannedFingerprints: scanned,
  };
  const probeSshTarget = vi.fn().mockResolvedValueOnce(missing).mockResolvedValue(matched);
  const installSshPublicKey = vi.fn().mockResolvedValue({
    status: "added" as const,
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: true,
    configAlias: "192.0.2.10",
    configWarning: null,
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
    trustSshHostKey: vi.fn(),
    installSshPublicKey,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  const panel = screen.getByRole("region", { name: "Verify SSH host key" });
  await expect.element(panel).toBeVisible();
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "workspace-token");
  await userEvent.click(panel.getByRole("button", { name: "Cancel" }));
  await expect.element(panel).not.toBeInTheDocument();
  await expect
    .element(screen.getByText("Host key confirmation cancelled. Re-probe to continue."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Install key and save" }))
    .not.toBeInTheDocument();
  expect(installSshPublicKey).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Probe" }));
  await expect.element(screen.getByRole("button", { name: "Install key and save" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Install key and save" }));
  await vi.waitFor(() => expect(installSshPublicKey).toHaveBeenCalledOnce());
});

it("blocks key installation during the probe debounce and while probing", async () => {
  let resolveProbe!: (result: unknown) => void;
  const pending = new Promise((resolve) => {
    resolveProbe = resolve;
  });
  const matched = {
    host: "192.0.2.10",
    port: 8089,
    kind: "cloud-ide" as const,
    banner: "SSH-2.0-OpenSSH_7.9",
    closedOnPort22: true,
    suggestedUsername: "root",
    systemUsername: "alice",
    hostKeyStatus: "matched" as const,
    knownHostsPattern: "[192.0.2.10]:8089",
    existingFingerprints: [],
    scannedFingerprints: [],
    localIdentity: null,
    pubkeyAuthReady: false,
    sshConfigAlias: null,
  };
  const probeSshTarget = vi
    .fn()
    .mockImplementationOnce(() => pending)
    .mockResolvedValue(matched);
  const installSshPublicKey = vi.fn().mockResolvedValue({
    status: "added" as const,
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: true,
    configAlias: "192.0.2.10",
    configWarning: null,
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
    installSshPublicKey,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  const install = screen.getByRole("button", { name: "Install key and save" });
  await expect.element(install).toBeDisabled();
  await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalledOnce());
  await expect.element(install).toBeDisabled();
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "workspace-token");
  await expect.element(install).toBeDisabled();
  expect(installSshPublicKey).not.toHaveBeenCalled();
  resolveProbe(matched);
  await expect.element(install).toBeEnabled();
  await userEvent.click(install);
  await vi.waitFor(() => expect(installSshPublicKey).toHaveBeenCalledOnce());
});

it("keeps a completed probe when editing the alias and installs with the new alias", async () => {
  const probeSshTarget = vi.fn().mockResolvedValue({
    host: "192.0.2.10",
    port: 8089,
    kind: "cloud-ide" as const,
    banner: "SSH-2.0-OpenSSH_7.9",
    closedOnPort22: true,
    suggestedUsername: "root",
    systemUsername: "alice",
    hostKeyStatus: "matched" as const,
    knownHostsPattern: "[192.0.2.10]:8089",
    existingFingerprints: [],
    scannedFingerprints: [],
    localIdentity: null,
    pubkeyAuthReady: false,
    sshConfigAlias: "old-alias",
  });
  const installSshPublicKey = vi.fn().mockResolvedValue({
    status: "added" as const,
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: true,
    configAlias: "new-alias",
    configWarning: null,
  });
  const bridge = {
    getCloudSandboxConfig: vi.fn().mockResolvedValue([]),
    saveCloudSandboxConfig: vi.fn(),
    clearCloudSandboxConfig: vi.fn(),
    resetCloudSandboxConfig: vi.fn(),
    probeSshTarget,
    installSshPublicKey,
  };
  await using screen = await render(<CloudSandboxSettings bridge={bridge} initiallyOpen />);
  await userEvent.click(screen.getByRole("button", { name: "Add server" }));
  await userEvent.fill(screen.getByPlaceholder("192.0.2.10"), "192.0.2.10");
  const alias = screen.getByRole("textbox", { name: "Alias (optional)" });
  await expect.element(alias).toHaveValue("old-alias");
  await userEvent.fill(alias, "new-alias");
  const install = screen.getByRole("button", { name: "Install key and save" });
  await expect.element(install).toBeEnabled();
  await userEvent.fill(screen.getByRole("textbox", { name: /password/iu }), "workspace-token");
  await userEvent.click(install);
  await vi.waitFor(() =>
    expect(installSshPublicKey).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "192.0.2.10",
        port: 8089,
        username: "root",
        password: "workspace-token",
        writeSshConfig: true,
        alias: "new-alias",
        connectionAlias: "192.0.2.10",
      }),
    ),
  );
});
