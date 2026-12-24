import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

vi.mock(import("../../hooks/useUiTranslation"), async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "en") };
});

const mocks = vi.hoisted(() => ({
  enroll: vi.fn(),
  connectSshEnvironment: vi.fn<(input?: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  refresh: () => {},
  discoveredHosts: [] as ReadonlyArray<{
    readonly alias: string;
    readonly hostname: string;
    readonly username: string | null;
    readonly port: number | null;
    readonly source: "ssh-config" | "known-hosts";
  }>,
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  enrollEncryptedRelay: mocks.enroll as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: mocks.discoveredHosts,
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { Atom: ReactiveAtom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: ReactiveAtom.make(
      compileResolvedKeybindingsConfig([
        { key: "mod+9", command: "thread.jump.1", when: "!modelPickerOpen" },
      ]),
    ) as never,
  };
});

import { EnvironmentId } from "@t3tools/contracts";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { toastManager } from "../ui/toast";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner({ prefill = null }: { readonly prefill?: AddEnvironmentPrefill | null }) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.connectSshEnvironment.mockClear();
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", {});
}

const remoteCard = () => page.getByRole("button", { name: /Remote link/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

function setDiscoveredHosts(hosts: typeof mocks.discoveredHosts) {
  mocks.discoveredHosts = hosts;
  return {
    [Symbol.dispose]() {
      mocks.discoveredHosts = [];
    },
  };
}

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });

  it("drops an SSH error when switching to Remote link", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    mocks.connectSshEnvironment.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("ssh: connection refused"))),
    );
    await openDialogOnSsh();
    await userEvent.type(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await expect.element(page.getByText(/connection refused/)).toBeInTheDocument();

    await userEvent.click(remoteCard());
    await expect.element(page.getByText(/connection refused/)).not.toBeInTheDocument();
  });

  it("requires confirmation before replacing a pinned host key in a trusted pairing link", async () => {
    using _bridge = setup();
    mocks.enroll
      .mockReset()
      .mockResolvedValueOnce(AsyncResult.success({ status: "changed" }))
      .mockResolvedValueOnce(AsyncResult.success({ status: "enrolled" }));
    await using _screen = await render(<Owner />);
    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    const pin = new Uint8Array(32).fill(1);
    const key = btoa(String.fromCharCode(...pin)).replace(/=+$/, "");
    await userEvent.fill(
      page.getByPlaceholder("backend.example.com"),
      `t3noise://pair#env=host&pin=${key}`,
    );
    await userEvent.click(page.getByRole("button", { name: "Connect with end-to-end encryption" }));
    await expect.element(page.getByText(/The host key changed/)).toBeInTheDocument();
    expect(mocks.enroll).toHaveBeenNthCalledWith(1, {
      pin: { environmentId: "host", key: pin },
      replacePin: false,
    });
    await userEvent.click(page.getByRole("button", { name: "Use the new host key" }));
    expect(mocks.enroll).toHaveBeenNthCalledWith(2, {
      pin: { environmentId: "host", key: pin },
      replacePin: true,
    });
  });

  it("clears the form after dismissing it on SSH", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.click(remoteCard());
    await userEvent.fill(page.getByPlaceholder("backend.example.com"), "devbox.example.com");
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.fill(page.getByRole("textbox", { name: "Username" }), "maria");
    await userEvent.fill(page.getByRole("textbox", { name: "Port" }), "2222");
    await userEvent.keyboard("{Escape}");

    await expectDefaultModeAfterReopen();
    await expect.element(page.getByPlaceholder("backend.example.com")).toHaveValue("");
    await expect.element(page.getByPlaceholder("PAIRCODE")).toHaveValue("");
    await userEvent.click(sshCard());
    await expect.element(page.getByPlaceholder("Search hosts or type devbox")).toHaveValue("");
    await expect.element(page.getByRole("textbox", { name: "Username" })).toHaveValue("");
    await expect.element(page.getByRole("textbox", { name: "Port" })).toHaveValue("");

    let finishConnection!: (result: AtomCommandResult<void, Error>) => void;
    const pending = new Promise<AtomCommandResult<void, Error>>((resolve) => {
      finishConnection = resolve;
    });
    mocks.connectSshEnvironment.mockImplementationOnce(() => pending);
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await userEvent.keyboard("{Escape}");
    await expectDefaultModeAfterReopen();
    finishConnection(AsyncResult.failure(Cause.fail(new Error("dismissed SSH attempt"))));
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: "Add environment" }))
      .toBeEnabled();
    await expect.element(page.getByText(/dismissed SSH attempt/)).not.toBeInTheDocument();
  });

  it("keeps a reopened dialog open when a dismissed SSH attempt succeeds", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    let finishConnection!: (result: AtomCommandResult<void, Error>) => void;
    mocks.connectSshEnvironment.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishConnection = resolve;
        }),
    );
    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    await userEvent.keyboard("{Escape}");
    await expectDefaultModeAfterReopen();

    finishConnection(AsyncResult.success(undefined));
    await expect
      .element(page.getByRole("dialog").getByRole("button", { name: "Add environment" }))
      .toBeEnabled();
    await expect.element(page.getByRole("dialog")).toBeInTheDocument();
    await expect.element(page.getByText("Environment connected")).not.toBeInTheDocument();
  });

  it("auto-probes Cloud IDE 8089, confirms host key, installs public key, and connects passwordless", async () => {
    mocks.connectSshEnvironment.mockClear();
    const probeSshTarget = vi
      .fn()
      .mockResolvedValueOnce({
        host: "192.0.2.10",
        port: 8089,
        kind: "cloud-ide",
        banner: "SSH-2.0-OpenSSH_7.9",
        closedOnPort22: true,
        suggestedUsername: "root",
        systemUsername: "alice",
        hostKeyStatus: "missing",
        knownHostsPattern: "[192.0.2.10]:8089",
        existingFingerprints: [],
        scannedFingerprints: [
          {
            keyType: "ECDSA",
            fingerprint: "SHA256:aspFj9YfnuG+eLZISvgFkFqwj2KrJQMLVXZ9Iyaoljo",
            bits: 256,
          },
        ],
        localIdentity: {
          path: "/home/alice/.ssh/id_rsa",
          displayPath: "~/.ssh/id_rsa",
          keyType: "RSA",
          bits: 3072,
        },
        pubkeyAuthReady: false,
        sshConfigAlias: null,
      })
      .mockResolvedValueOnce({
        host: "192.0.2.10",
        port: 8089,
        kind: "cloud-ide",
        banner: "SSH-2.0-OpenSSH_7.9",
        closedOnPort22: true,
        suggestedUsername: "root",
        systemUsername: "alice",
        hostKeyStatus: "matched",
        knownHostsPattern: "[192.0.2.10]:8089",
        existingFingerprints: [
          {
            keyType: "ECDSA",
            fingerprint: "SHA256:aspFj9YfnuG+eLZISvgFkFqwj2KrJQMLVXZ9Iyaoljo",
            bits: 256,
          },
        ],
        scannedFingerprints: [
          {
            keyType: "ECDSA",
            fingerprint: "SHA256:aspFj9YfnuG+eLZISvgFkFqwj2KrJQMLVXZ9Iyaoljo",
            bits: 256,
          },
        ],
        localIdentity: {
          path: "/home/alice/.ssh/id_rsa",
          displayPath: "~/.ssh/id_rsa",
          keyType: "RSA",
          bits: 3072,
        },
        pubkeyAuthReady: false,
        sshConfigAlias: null,
      });
    const trustSshHostKey = vi.fn().mockResolvedValue(undefined);
    const installSshPublicKey = vi.fn().mockResolvedValue({
      status: "added",
      identity: {
        path: "/home/alice/.ssh/id_rsa",
        displayPath: "~/.ssh/id_rsa",
        keyType: "RSA",
        bits: 3072,
      },
      remoteHostname: "ide-bj-system",
      verifiedBatchMode: true,
      configAlias: "dev-workspace",
      configWarning: null,
    });
    using _bridge = stubGlobal("desktopBridge", {
      probeSshTarget,
      trustSshHostKey,
      installSshPublicKey,
    });
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");

    await expect.element(page.getByRole("textbox", { name: "Username" })).toHaveValue("root");
    await expect.element(page.getByRole("textbox", { name: "Port" })).toHaveValue("8089");
    await expect
      .element(page.getByText("SHA256:aspFj9YfnuG+eLZISvgFkFqwj2KrJQMLVXZ9Iyaoljo"))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Trust and continue" }));
    await vi.waitFor(() =>
      expect(trustSshHostKey).toHaveBeenCalledWith({
        host: "192.0.2.10",
        port: 8089,
        replace: false,
        expectedFingerprints: ["SHA256:aspFj9YfnuG+eLZISvgFkFqwj2KrJQMLVXZ9Iyaoljo"],
      }),
    );

    const passwordInput = page.getByPlaceholder("Only for this connection");
    await expect.element(passwordInput).toBeVisible();
    await userEvent.fill(passwordInput, "workspace-token-123");
    await userEvent.fill(page.getByRole("textbox", { name: "Alias" }), "dev-workspace");
    await userEvent.click(page.getByRole("button", { name: "Verify and install key" }));

    await vi.waitFor(() =>
      expect(installSshPublicKey).toHaveBeenCalledWith({
        host: "192.0.2.10",
        port: 8089,
        username: "root",
        password: "workspace-token-123",
        writeSshConfig: true,
        alias: "dev-workspace",
        connectionAlias: "192.0.2.10",
      }),
    );
    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      target: {
        alias: "dev-workspace",
        hostname: "192.0.2.10",
        username: "root",
        port: 8089,
      },
    });
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).not.toHaveProperty("password");
  });

  it("keeps the original connection alias when key installation does not write SSH config", async () => {
    mocks.connectSshEnvironment.mockClear();
    const probeSshTarget = vi.fn().mockResolvedValue(
      standardProbeResult({
        host: "192.0.2.10",
        port: 8089,
        kind: "cloud-ide",
        suggestedUsername: "root",
        hostKeyStatus: "matched",
        knownHostsPattern: "[192.0.2.10]:8089",
        pubkeyAuthReady: false,
        sshConfigAlias: "dev-alias",
        usesSshConfigProxy: false,
      }),
    );
    const installSshPublicKey = vi.fn().mockResolvedValue({
      status: "added",
      identity: {
        path: "/home/alice/.ssh/id_ed25519",
        displayPath: "~/.ssh/id_ed25519",
        keyType: "ED25519",
        bits: 256,
      },
      remoteHostname: "host",
      verifiedBatchMode: true,
      configAlias: null,
      configWarning: null,
    });
    using _bridge = stubGlobal("desktopBridge", { probeSshTarget, installSshPublicKey });
    await using _screen = await render(<Owner />);
    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "dev-alias");
    await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalled());
    const saveConfig = page.getByRole("checkbox", { name: /Save to/ });
    await expect.element(saveConfig).toBeChecked();
    await userEvent.click(saveConfig);
    await expect.element(saveConfig).not.toBeChecked();
    const installButton = page.getByRole("button", { name: "Verify and install key" });
    await userEvent.fill(page.getByPlaceholder("Only for this connection"), "workspace-token");
    await expect.element(installButton).toBeEnabled();
    await userEvent.click(installButton);
    await vi.waitFor(() =>
      expect(installSshPublicKey).toHaveBeenCalledWith({
        host: "192.0.2.10",
        port: 8089,
        username: "root",
        password: "workspace-token",
        writeSshConfig: false,
        alias: null,
        connectionAlias: "dev-alias",
      }),
    );
  });

  it("keeps the original connection alias when saving under a custom SSH config alias", async () => {
    mocks.connectSshEnvironment.mockClear();
    const probeSshTarget = vi.fn().mockResolvedValue(
      standardProbeResult({
        host: "192.0.2.10",
        port: 8089,
        kind: "cloud-ide",
        suggestedUsername: "root",
        hostKeyStatus: "matched",
        knownHostsPattern: "[192.0.2.10]:8089",
        pubkeyAuthReady: false,
        sshConfigAlias: "dev-alias",
        usesSshConfigProxy: false,
      }),
    );
    const installSshPublicKey = vi.fn().mockResolvedValue({
      status: "added",
      identity: {
        path: "/home/alice/.ssh/id_ed25519",
        displayPath: "~/.ssh/id_ed25519",
        keyType: "ED25519",
        bits: 256,
      },
      remoteHostname: "host",
      verifiedBatchMode: true,
      configAlias: "custom-name",
      configWarning: null,
    });
    using _bridge = stubGlobal("desktopBridge", { probeSshTarget, installSshPublicKey });
    await using _screen = await render(<Owner />);
    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "dev-alias");
    await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalled());
    const installButton = page.getByRole("button", { name: "Verify and install key" });
    await userEvent.fill(page.getByRole("textbox", { name: "Alias" }), "custom-name");
    await userEvent.fill(page.getByPlaceholder("Only for this connection"), "workspace-token");
    await expect.element(installButton).toBeEnabled();
    await userEvent.click(installButton);
    await vi.waitFor(() =>
      expect(installSshPublicKey).toHaveBeenCalledWith({
        host: "192.0.2.10",
        port: 8089,
        username: "root",
        password: "workspace-token",
        writeSshConfig: true,
        alias: "custom-name",
        connectionAlias: "dev-alias",
      }),
    );
  });

  it("reports proxy-alias key installation rejection instead of connecting with the password", async () => {
    mocks.connectSshEnvironment.mockClear();
    const probeSshTarget = vi.fn().mockResolvedValue(
      standardProbeResult({
        host: "192.0.2.10",
        port: 8089,
        kind: "cloud-ide",
        suggestedUsername: "root",
        hostKeyStatus: "matched",
        knownHostsPattern: "[192.0.2.10]:8089",
        pubkeyAuthReady: false,
        sshConfigAlias: "dev-alias",
        usesSshConfigProxy: false,
      }),
    );
    const installSshPublicKey = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'Public key installation is not supported for SSH config proxy host "dev-alias". Connect through your SSH config alias instead.',
        ),
      );
    using _bridge = stubGlobal("desktopBridge", { probeSshTarget, installSshPublicKey });
    await using _screen = await render(<Owner />);
    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "dev-alias");
    await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalled());
    const installButton = page.getByRole("button", { name: "Verify and install key" });
    await userEvent.fill(page.getByPlaceholder("Only for this connection"), "workspace-token");
    await expect.element(installButton).toBeEnabled();
    await userEvent.click(installButton);
    await vi.waitFor(() =>
      expect(installSshPublicKey).toHaveBeenCalledWith(
        expect.objectContaining({ connectionAlias: "dev-alias" }),
      ),
    );
    await expect.element(page.getByText(/proxy/iu)).toBeVisible();
    expect(mocks.connectSshEnvironment).not.toHaveBeenCalled();
  });

  it("keeps manual public-key and ssh-config choices after re-probing", async () => {
    const probeResult = {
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
      localIdentity: {
        path: "/home/alice/.ssh/id_rsa",
        displayPath: "~/.ssh/id_rsa",
        keyType: "RSA",
        bits: 3072,
      },
      pubkeyAuthReady: false,
      sshConfigAlias: null,
    };
    const probeSshTarget = vi.fn().mockResolvedValue(probeResult);
    using _bridge = stubGlobal("desktopBridge", {
      probeSshTarget,
      installSshPublicKey: vi.fn(),
    });
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
    const install = page.getByRole("checkbox", { name: /Install local public key/ });
    const saveConfig = page.getByRole("checkbox", { name: /Save to/ });
    await expect.element(install).toBeChecked();
    await expect.element(saveConfig).toBeChecked();

    await userEvent.click(saveConfig);
    await expect.element(saveConfig).not.toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Re-probe" }));
    await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalledTimes(2));
    await expect.element(saveConfig).not.toBeChecked();

    await userEvent.click(install);
    await expect.element(install).not.toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Re-probe" }));
    await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalledTimes(3));
    await expect.element(install).not.toBeChecked();
  });

  it("does not report a Cloud Sandbox match when the entered username differs", async () => {
    const probeSshTarget = vi.fn().mockResolvedValue({
      host: "192.0.2.10",
      port: 22,
      kind: "standard",
      banner: "SSH-2.0-OpenSSH_8.0",
      closedOnPort22: false,
      suggestedUsername: "alice",
      systemUsername: "alice",
      hostKeyStatus: "matched",
      knownHostsPattern: "192.0.2.10",
      existingFingerprints: [],
      scannedFingerprints: [],
      localIdentity: null,
      pubkeyAuthReady: false,
      sshConfigAlias: null,
    });
    using _bridge = stubGlobal("desktopBridge", {
      cloudSandboxEnabled: vi.fn(async () => true),
      getCloudSandboxConfig: vi.fn(async () => [{ hostname: "192.0.2.10", port: 22 }]),
      probeSshTarget,
    });
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByRole("textbox", { name: "Username" }), "root");
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
    await vi.waitFor(() =>
      expect(probeSshTarget).toHaveBeenCalledWith({
        host: "192.0.2.10",
        port: null,
        username: "root",
      }),
    );
    await expect.element(page.getByPlaceholder("Only for this connection")).toBeVisible();
    await expect.element(page.getByText("Cloud Sandbox matched")).not.toBeInTheDocument();
  });
});

it("keeps username and port editable when unreachable and only allows direct connect for ssh-config aliases", async () => {
  const probeSshTarget = vi.fn(
    async (input: { readonly host: string; readonly port?: number | null }) => {
      if (input.host === "proxy-alias") {
        return {
          host: "proxy-alias",
          port: null,
          kind: "unreachable" as const,
          banner: null,
          closedOnPort22: false,
          suggestedUsername: "root",
          systemUsername: "alice",
          hostKeyStatus: "unknown" as const,
          knownHostsPattern: null,
          existingFingerprints: [],
          scannedFingerprints: [],
          localIdentity: null,
          pubkeyAuthReady: false,
          sshConfigAlias: "proxy-alias",
          usesSshConfigProxy: true,
        };
      }
      return {
        host: input.host,
        port: null,
        kind: "unreachable" as const,
        banner: null,
        closedOnPort22: false,
        suggestedUsername: "root",
        systemUsername: "alice",
        hostKeyStatus: "unknown" as const,
        knownHostsPattern: null,
        existingFingerprints: [],
        scannedFingerprints: [],
        localIdentity: null,
        pubkeyAuthReady: false,
        sshConfigAlias: null,
        usesSshConfigProxy: false,
      };
    },
  );
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  await expect.element(page.getByText(/SSH service is not running/)).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Username" })).toBeVisible();
  const portInput = page.getByRole("textbox", { name: "Port" });
  await userEvent.fill(portInput, "2222");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({
      host: "192.0.2.10",
      port: 2222,
      username: null,
    }),
  );
  await userEvent.click(portInput);
  await userEvent.keyboard("{Enter}");
  expect(mocks.connectSshEnvironment).not.toHaveBeenCalled();

  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "proxy-alias");
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByRole("button", { name: "Add environment" })).toBeVisible();
  await userEvent.click(dialog.getByRole("button", { name: "Add environment" }));
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
    target: { alias: "proxy-alias", hostname: "proxy-alias" },
  });
});

it("does not connect through a shadowed config alias or send the password to a mismatched endpoint", async () => {
  const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("test-toast");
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
    localIdentity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    pubkeyAuthReady: false,
    sshConfigAlias: null,
  });
  const installSshPublicKey = vi.fn().mockResolvedValue({
    status: "added",
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: false,
    configAlias: "dev-workspace",
    configWarning: null,
    configWarningCode: "config-shadowed",
    configWarningDetails: { hostname: "192.0.2.99", port: 22, user: "override" },
  });
  using _bridge = stubGlobal("desktopBridge", {
    probeSshTarget,
    trustSshHostKey: vi.fn(),
    installSshPublicKey,
  });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  await expect.element(page.getByRole("textbox", { name: "Username" })).toHaveValue("root");
  const passwordInput = page.getByPlaceholder("Only for this connection");
  await expect.element(passwordInput).toBeVisible();
  await userEvent.fill(passwordInput, "workspace-token");
  await userEvent.click(page.getByRole("button", { name: "Verify and install key" }));
  await vi.waitFor(() => expect(installSshPublicKey).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: "SSH config notice",
        description: expect.stringContaining("Effective settings"),
      }),
    ),
  );
  expect(mocks.connectSshEnvironment).not.toHaveBeenCalled();
  toastAdd.mockRestore();
});

it("preserves edited username and port across Re-probe", async () => {
  const probeSshTarget = vi.fn(
    async (input: {
      readonly host: string;
      readonly port?: number | null;
      readonly username?: string | null;
    }) => ({
      host: input.host,
      port: null,
      kind: "unreachable" as const,
      banner: null,
      closedOnPort22: false,
      suggestedUsername: "root",
      systemUsername: "alice",
      hostKeyStatus: "unknown" as const,
      knownHostsPattern: null,
      existingFingerprints: [],
      scannedFingerprints: [],
      localIdentity: null,
      pubkeyAuthReady: false,
      sshConfigAlias: null,
      usesSshConfigProxy: false,
    }),
  );
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  await expect.element(page.getByText(/SSH service is not running/)).toBeVisible();
  await userEvent.fill(page.getByRole("textbox", { name: "Username" }), "alice");
  await userEvent.fill(page.getByRole("textbox", { name: "Port" }), "2222");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({
      host: "192.0.2.10",
      port: 2222,
      username: "alice",
    }),
  );
  const callsBefore = probeSshTarget.mock.calls.length;
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Re-probe" }).first());
  await vi.waitFor(() => expect(probeSshTarget.mock.calls.length).toBeGreaterThan(callsBefore));
  expect(probeSshTarget.mock.calls.at(-1)![0]).toEqual({
    host: "192.0.2.10",
    port: 2222,
    username: "alice",
  });
  await expect.element(page.getByRole("textbox", { name: "Username" })).toHaveValue("alice");
  await expect.element(page.getByRole("textbox", { name: "Port" })).toHaveValue("2222");
});

it("clears previous auto-filled fields and probe state when switching to another host", async () => {
  const probeSshTarget = vi.fn((input: { readonly host: string }) => {
    if (input.host === "192.0.2.10") {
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
    }
    return new Promise(() => {});
  });
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  await expect.element(page.getByRole("textbox", { name: "Username" })).toHaveValue("root");
  await expect.element(page.getByRole("textbox", { name: "Port" })).toHaveValue("8089");
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.20");
  await expect.element(page.getByRole("textbox", { name: "Username" })).toHaveValue("");
  await expect.element(page.getByRole("textbox", { name: "Port" })).toHaveValue("");
  await expect
    .element(page.getByText("Cloud IDE detected (8089) · Auto-filled root and port."))
    .not.toBeInTheDocument();
});

function standardProbeResult(overrides: Record<string, unknown> = {}) {
  return {
    host: "192.0.2.10",
    port: 22,
    kind: "standard" as const,
    banner: "SSH-2.0-OpenSSH_8.0",
    closedOnPort22: false,
    suggestedUsername: "alice",
    systemUsername: "alice",
    hostKeyStatus: "matched" as const,
    knownHostsPattern: "192.0.2.10",
    existingFingerprints: [],
    scannedFingerprints: [],
    localIdentity: null,
    pubkeyAuthReady: true,
    sshConfigAlias: null,
    ...overrides,
  };
}

it("blocks submission during the 320ms probe debounce window", async () => {
  mocks.connectSshEnvironment.mockClear();
  const probeSshTarget = vi.fn().mockResolvedValue(standardProbeResult());
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  const hostInput = page.getByPlaceholder("Search hosts or type devbox");
  await userEvent.fill(hostInput, "192.0.2.10");
  const addButton = page.getByRole("dialog").getByRole("button", { name: "Add environment" });
  await expect.element(addButton).toBeDisabled();
  await userEvent.click(hostInput);
  await userEvent.keyboard("{Enter}");
  expect(mocks.connectSshEnvironment).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(probeSshTarget).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Passwordless SSH key ready.")).toBeVisible();
  await expect.element(addButton).toBeEnabled();
  await userEvent.click(addButton);
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
    expectedHostname: "192.0.2.10",
  });
});

it("keeps submission blocked after cancelling the host key panel until re-probe", async () => {
  mocks.connectSshEnvironment.mockClear();
  const missing = standardProbeResult({
    hostKeyStatus: "missing",
    knownHostsPattern: "192.0.2.10",
    scannedFingerprints: [{ keyType: "ED25519", fingerprint: "SHA256:new-key", bits: 256 }],
    pubkeyAuthReady: false,
  });
  const matched = standardProbeResult();
  const probeSshTarget = vi.fn().mockResolvedValueOnce(missing).mockResolvedValue(matched);
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget, trustSshHostKey: vi.fn() });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  const verifyPanel = page.getByRole("region", { name: "Verify SSH host key" });
  await expect.element(verifyPanel).toBeVisible();
  await userEvent.click(verifyPanel.getByRole("button", { name: "Cancel" }));
  await expect.element(verifyPanel).not.toBeInTheDocument();
  await expect
    .element(page.getByText("Host key confirmation cancelled. Re-probe to continue."))
    .toBeVisible();
  const addButton = page.getByRole("dialog").getByRole("button", { name: "Add environment" });
  await expect.element(addButton).not.toBeInTheDocument();
  await userEvent.click(page.getByPlaceholder("Search hosts or type devbox"));
  await userEvent.keyboard("{Enter}");
  expect(mocks.connectSshEnvironment).not.toHaveBeenCalled();

  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Re-probe" }));
  await expect.element(page.getByText("Passwordless SSH key ready.")).toBeVisible();
  await expect.element(addButton).toBeEnabled();
  await userEvent.click(addButton);
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
});

it("shows a revoked host key as non-trustable and keeps submission blocked", async () => {
  mocks.connectSshEnvironment.mockClear();
  const probeSshTarget = vi.fn().mockResolvedValue(
    standardProbeResult({
      hostKeyStatus: "revoked",
      pubkeyAuthReady: false,
      scannedFingerprints: [{ keyType: "ED25519", fingerprint: "SHA256:revoked", bits: 256 }],
    }),
  );
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget, trustSshHostKey: vi.fn() });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  await expect
    .element(
      page.getByText(
        "The SSH host key is marked revoked in ~/.ssh/known_hosts and cannot be trusted.",
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Replace key and continue" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Trust and continue" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByPlaceholder("Only for this connection")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Add environment" }))
    .toBeDisabled();
  expect(mocks.connectSshEnvironment).not.toHaveBeenCalled();
});

it("ignores a late trust result from a previous target without clearing the new pending state", async () => {
  let resolveFirst!: () => void;
  let resolveSecond!: () => void;
  const firstTrust = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });
  const secondTrust = new Promise<void>((resolve) => {
    resolveSecond = resolve;
  });
  const probeSshTarget = vi.fn((input: { readonly host: string }) =>
    Promise.resolve(
      standardProbeResult({
        host: input.host,
        knownHostsPattern: input.host,
        hostKeyStatus: "missing",
        pubkeyAuthReady: false,
        scannedFingerprints: [
          { keyType: "ED25519", fingerprint: `SHA256:${input.host}`, bits: 256 },
        ],
      }),
    ),
  );
  const trustSshHostKey = vi.fn((input: { readonly host: string }) =>
    input.host === "192.0.2.10" ? firstTrust : secondTrust,
  );
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget, trustSshHostKey });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  const hostInput = page.getByPlaceholder("Search hosts or type devbox");
  await userEvent.fill(hostInput, "192.0.2.10");
  const firstPanel = page.getByRole("region", { name: "Verify SSH host key" });
  await expect.element(firstPanel).toBeVisible();
  await userEvent.click(firstPanel.getByRole("button", { name: "Trust and continue" }));
  await expect.element(firstPanel.getByRole("button", { name: "Saving…" })).toBeDisabled();

  await userEvent.fill(hostInput, "192.0.2.20");
  await vi.waitFor(() => expect(page.getByText("SHA256:192.0.2.20")).toBeVisible());
  const secondPanel = page.getByRole("region", { name: "Verify SSH host key" });
  await userEvent.click(secondPanel.getByRole("button", { name: "Trust and continue" }));
  const secondSaving = secondPanel.getByRole("button", { name: "Saving…" });
  await expect.element(secondSaving).toBeDisabled();

  await act(async () => {
    resolveFirst();
  });
  await expect.element(secondSaving).toBeDisabled();
  expect(secondSaving.element().textContent).toContain("Saving");

  resolveSecond();
  await vi.waitFor(() => expect(trustSshHostKey).toHaveBeenCalledTimes(2));
});

it("connects a proxy alias through the alias without direct password or key install", async () => {
  mocks.connectSshEnvironment.mockClear();
  const probeSshTarget = vi.fn().mockResolvedValue(
    standardProbeResult({
      host: "192.0.2.50",
      port: 22,
      suggestedUsername: "root",
      hostKeyStatus: "unknown",
      knownHostsPattern: null,
      pubkeyAuthReady: false,
      sshConfigAlias: "proxy-alias",
      usesSshConfigProxy: true,
    }),
  );
  const installSshPublicKey = vi.fn();
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget, installSshPublicKey });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "proxy-alias");
  await expect
    .element(page.getByText("Uses an SSH config proxy; connecting through the alias."))
    .toBeVisible();
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add environment" }));
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  const input = mocks.connectSshEnvironment.mock.calls[0]![0] as Record<string, unknown>;
  expect(input).toMatchObject({
    target: {
      alias: "proxy-alias",
      hostname: "192.0.2.50",
      username: "root",
      port: 22,
    },
    expectedHostname: "192.0.2.50",
    disableCloudSandboxPassword: true,
  });
  expect(input).not.toHaveProperty("password");
  expect(installSshPublicKey).not.toHaveBeenCalled();
});

it("falls back to the direct verified endpoint with sandbox passwords disabled when config is shadowed", async () => {
  const toastAdd = vi.spyOn(toastManager, "add").mockReturnValue("test-toast");
  mocks.connectSshEnvironment.mockClear();
  const probeSshTarget = vi.fn().mockResolvedValue(
    standardProbeResult({
      host: "192.0.2.10",
      port: 8089,
      kind: "cloud-ide",
      suggestedUsername: "root",
      hostKeyStatus: "matched",
      knownHostsPattern: "[192.0.2.10]:8089",
      pubkeyAuthReady: false,
      localIdentity: {
        path: "/home/alice/.ssh/id_ed25519",
        displayPath: "~/.ssh/id_ed25519",
        keyType: "ED25519",
        bits: 256,
      },
    }),
  );
  const installSshPublicKey = vi.fn().mockResolvedValue({
    status: "added",
    identity: {
      path: "/home/alice/.ssh/id_ed25519",
      displayPath: "~/.ssh/id_ed25519",
      keyType: "ED25519",
      bits: 256,
    },
    remoteHostname: "ide-bj",
    verifiedBatchMode: true,
    configAlias: "dev-workspace",
    configWarning: null,
    configWarningCode: "config-shadowed",
    configWarningDetails: { hostname: "192.0.2.99", port: 22, user: "override" },
  });
  using _bridge = stubGlobal("desktopBridge", {
    probeSshTarget,
    trustSshHostKey: vi.fn(),
    installSshPublicKey,
  });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  await expect.element(page.getByRole("textbox", { name: "Username" })).toHaveValue("root");
  const passwordInput = page.getByPlaceholder("Only for this connection");
  await expect.element(passwordInput).toBeVisible();
  await userEvent.fill(passwordInput, "workspace-token");
  await userEvent.click(page.getByRole("button", { name: "Verify and install key" }));
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  const input = mocks.connectSshEnvironment.mock.calls[0]![0] as Record<string, unknown>;
  expect(input).toMatchObject({
    target: {
      alias: "192.0.2.10",
      hostname: "192.0.2.10",
      username: "root",
      port: 8089,
    },
    expectedHostname: "192.0.2.10",
    disableCloudSandboxPassword: true,
  });
  expect(input).not.toHaveProperty("password");
  toastAdd.mockRestore();
});

it("keeps inline and cleared usernames consistent across probe and connection", async () => {
  mocks.connectSshEnvironment.mockClear();
  const probeSshTarget = vi.fn().mockResolvedValue(
    standardProbeResult({
      host: "192.0.2.10",
      suggestedUsername: "alice",
      systemUsername: "alice",
      pubkeyAuthReady: true,
    }),
  );
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "alice@192.0.2.10");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({
      host: "192.0.2.10",
      port: null,
      username: "alice",
    }),
  );
  const usernameInput = page.getByRole("textbox", { name: "Username" });
  await userEvent.fill(usernameInput, "bob");
  await vi.waitFor(() =>
    expect(probeSshTarget.mock.calls.at(-1)![0]).toMatchObject({ username: "bob" }),
  );
  await userEvent.fill(usernameInput, "");
  await vi.waitFor(() =>
    expect(probeSshTarget.mock.calls.at(-1)![0]).toMatchObject({ username: "alice" }),
  );
  await expect.element(page.getByText("Passwordless SSH key ready.")).toBeVisible();
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Add environment" }));
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
    target: { alias: "192.0.2.10", hostname: "192.0.2.10", username: "alice" },
    expectedHostname: "192.0.2.10",
  });
});

it("disables Re-probe while trusting and re-probes the same target after acceptance", async () => {
  mocks.connectSshEnvironment.mockClear();
  let resolveTrust!: () => void;
  const trustPending = new Promise<void>((resolve) => {
    resolveTrust = resolve;
  });
  const missing = standardProbeResult({
    hostKeyStatus: "missing",
    knownHostsPattern: "192.0.2.10",
    scannedFingerprints: [{ keyType: "ED25519", fingerprint: "SHA256:new-key", bits: 256 }],
    pubkeyAuthReady: false,
  });
  const matched = standardProbeResult();
  const probeSshTarget = vi.fn().mockResolvedValueOnce(missing).mockResolvedValue(matched);
  const trustSshHostKey = vi.fn(() => trustPending);
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget, trustSshHostKey });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  const panel = page.getByRole("region", { name: "Verify SSH host key" });
  await expect.element(panel).toBeVisible();
  const reprobe = page.getByRole("dialog").getByRole("button", { name: "Re-probe" });
  await expect.element(reprobe).toBeEnabled();
  await userEvent.click(panel.getByRole("button", { name: "Trust and continue" }));
  await expect.element(panel.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await expect.element(reprobe).toBeDisabled();
  await act(async () => {
    resolveTrust();
  });
  await expect.element(page.getByText("Passwordless SSH key ready.")).toBeVisible();
  await expect.element(page.getByText("SHA256:new-key")).not.toBeInTheDocument();
  expect(probeSshTarget).toHaveBeenCalledTimes(2);
  expect(probeSshTarget.mock.calls[1]![0]).toMatchObject({ host: "192.0.2.10" });
  await expect.element(reprobe).toBeEnabled();
});

it("ignores a stale suggestion resolution after the user types another target", async () => {
  mocks.connectSshEnvironment.mockClear();
  using _hosts = setDiscoveredHosts([
    {
      alias: "devbox",
      hostname: "192.0.2.50",
      username: "alice",
      port: null,
      source: "ssh-config",
    },
  ]);
  let resolveSshHost!: (target: {
    alias: string;
    hostname: string;
    username: string | null;
    port: number | null;
  }) => void;
  const pendingResolve = new Promise<{
    alias: string;
    hostname: string;
    username: string | null;
    port: number | null;
  }>((resolve) => {
    resolveSshHost = resolve;
  });
  const resolveSshHostMock = vi.fn(() => pendingResolve);
  const probeSshTarget = vi.fn((input: { readonly host: string }) =>
    Promise.resolve(
      standardProbeResult({
        host: input.host,
        port: 22,
        knownHostsPattern: input.host,
        pubkeyAuthReady: true,
      }),
    ),
  );
  using _bridge = stubGlobal("desktopBridge", {
    probeSshTarget,
    resolveSshHost: resolveSshHostMock,
  });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  const hostInput = page.getByPlaceholder("Search hosts or type devbox");
  await userEvent.click(hostInput);
  await expect.element(page.getByRole("option", { name: /devbox/ })).toBeVisible();
  await userEvent.click(page.getByRole("option", { name: /devbox/ }));
  await vi.waitFor(() => expect(resolveSshHostMock).toHaveBeenCalledWith("devbox"));
  await userEvent.fill(hostInput, "192.0.2.10");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith(expect.objectContaining({ host: "192.0.2.10" })),
  );
  await act(async () => {
    resolveSshHost({ alias: "devbox", hostname: "192.0.2.50", username: "bob", port: 22 });
  });
  await expect.element(hostInput).toHaveValue("192.0.2.10");
  await expect.element(page.getByText("Passwordless SSH key ready.")).toBeVisible();
  await expect.element(page.getByPlaceholder("alice")).toHaveValue("");
  expect(probeSshTarget).not.toHaveBeenCalledWith(expect.objectContaining({ host: "devbox" }));
});

it("selects a host suggestion with the keyboard shortcut", async () => {
  using _hosts = setDiscoveredHosts([
    {
      alias: "devbox",
      hostname: "192.0.2.50",
      username: "alice",
      port: null,
      source: "ssh-config",
    },
  ]);
  const resolveSshHostMock = vi.fn(async (alias: string) => ({
    alias,
    hostname: "192.0.2.50",
    username: "alice",
    port: 22,
  }));
  const probeSshTarget = vi.fn(() =>
    Promise.resolve(
      standardProbeResult({
        host: "192.0.2.50",
        port: 22,
        knownHostsPattern: "192.0.2.50",
        pubkeyAuthReady: true,
      }),
    ),
  );
  using _bridge = stubGlobal("desktopBridge", {
    probeSshTarget,
    resolveSshHost: resolveSshHostMock,
  });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  const hostInput = page.getByPlaceholder("Search hosts or type devbox");
  await userEvent.click(hostInput);
  await expect.element(page.getByRole("option", { name: /devbox/ })).toBeVisible();
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  await userEvent.keyboard(isMac ? "{Meta>}9{/Meta}" : "{Control>}9{/Control}");
  await vi.waitFor(() => expect(resolveSshHostMock).toHaveBeenCalledWith("devbox"));
  await expect.element(hostInput).toHaveValue("devbox");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith(expect.objectContaining({ host: "devbox" })),
  );
});

it("blocks submission for an inline port-zero target with a separate port override", async () => {
  mocks.connectSshEnvironment.mockClear();
  const probeSshTarget = vi.fn().mockResolvedValue(
    standardProbeResult({
      host: "devbox",
      port: 22,
      knownHostsPattern: "devbox",
      suggestedUsername: "alice",
      systemUsername: "alice",
      pubkeyAuthReady: true,
    }),
  );
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  const hostInput = page.getByPlaceholder("Search hosts or type devbox");
  await userEvent.fill(hostInput, "devbox:0");
  const portInput = page.getByRole("textbox", { name: "Port" });
  await userEvent.fill(portInput, "22");
  const addButton = page.getByRole("dialog").getByRole("button", { name: "Add environment" });
  await expect.element(addButton).toBeDisabled();
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({
      host: "devbox",
      port: 22,
      username: null,
    }),
  );
  await expect.element(page.getByText("Passwordless SSH key ready.")).toBeVisible();
  await expect.element(addButton).toBeEnabled();
  await userEvent.click(addButton);
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
    target: { alias: "devbox", hostname: "devbox", username: "alice", port: 22 },
  });
});

it("keeps a fallback username consistent after the user clears the independent field", async () => {
  mocks.connectSshEnvironment.mockClear();
  const localIdentity = {
    path: "/home/alice/.ssh/id_ed25519",
    displayPath: "~/.ssh/id_ed25519",
    keyType: "ED25519",
    bits: 256,
  };
  const probeSshTarget = vi.fn().mockResolvedValue(
    standardProbeResult({
      host: "192.0.2.10",
      port: 8089,
      kind: "cloud-ide",
      suggestedUsername: "root",
      systemUsername: "alice",
      hostKeyStatus: "matched",
      knownHostsPattern: "[192.0.2.10]:8089",
      localIdentity,
      pubkeyAuthReady: false,
    }),
  );
  const installSshPublicKey = vi.fn().mockResolvedValue({
    status: "added",
    identity: localIdentity,
    remoteHostname: "ide-bj",
    verifiedBatchMode: true,
    configAlias: "192.0.2.10",
    configWarning: null,
  });
  using _bridge = stubGlobal("desktopBridge", { probeSshTarget, installSshPublicKey });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  const usernameInput = page.getByRole("textbox", { name: "Username" });
  await expect.element(usernameInput).toHaveValue("root");
  await userEvent.fill(usernameInput, "");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({ host: "192.0.2.10", port: null, username: null }),
  );
  await vi.waitFor(
    () =>
      expect(probeSshTarget).toHaveBeenCalledWith(expect.objectContaining({ username: "root" })),
    { timeout: 3000 },
  );
  await expect.element(page.getByText("Cloud Sandbox matched")).not.toBeInTheDocument();
  const installButton = page.getByRole("button", { name: "Verify and install key" });
  await userEvent.fill(page.getByPlaceholder("Only for this connection"), "workspace-token");
  await expect.element(installButton).toBeEnabled();
  await userEvent.click(installButton);
  await vi.waitFor(() =>
    expect(installSshPublicKey).toHaveBeenCalledWith(expect.objectContaining({ username: "root" })),
  );
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
    target: {
      alias: "192.0.2.10",
      hostname: "192.0.2.10",
      username: "root",
      port: 8089,
    },
    expectedHostname: "192.0.2.10",
    disableCloudSandboxPassword: true,
  });
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).not.toHaveProperty("password");
});

it("matches Cloud Sandbox credentials for the fallback username and connects with it", async () => {
  mocks.connectSshEnvironment.mockClear();
  const localIdentity = {
    path: "/home/alice/.ssh/id_ed25519",
    displayPath: "~/.ssh/id_ed25519",
    keyType: "ED25519",
    bits: 256,
  };
  const probeSshTarget = vi.fn().mockResolvedValue(
    standardProbeResult({
      host: "192.0.2.10",
      port: 8089,
      kind: "cloud-ide",
      suggestedUsername: "root",
      systemUsername: "alice",
      hostKeyStatus: "matched",
      knownHostsPattern: "[192.0.2.10]:8089",
      localIdentity,
      pubkeyAuthReady: false,
    }),
  );
  const installSshPublicKey = vi.fn();
  using _bridge = stubGlobal("desktopBridge", {
    cloudSandboxEnabled: vi.fn(async () => true),
    getCloudSandboxConfig: vi
      .fn()
      .mockResolvedValue([{ hostname: "192.0.2.10", port: 8089, username: "root" }]),
    probeSshTarget,
    installSshPublicKey,
  });
  await using _screen = await render(<Owner />);
  await openDialogOnSsh();
  await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "192.0.2.10");
  const usernameInput = page.getByRole("textbox", { name: "Username" });
  await expect.element(usernameInput).toHaveValue("root");
  await userEvent.fill(usernameInput, "");
  await vi.waitFor(() =>
    expect(probeSshTarget).toHaveBeenCalledWith({ host: "192.0.2.10", port: null, username: null }),
  );
  await vi.waitFor(
    () =>
      expect(probeSshTarget).toHaveBeenCalledWith(expect.objectContaining({ username: "root" })),
    { timeout: 3000 },
  );
  await expect.element(page.getByText("Cloud Sandbox matched")).toBeVisible();
  const submit = page.getByRole("dialog").getByRole("button", { name: "Add environment" });
  await expect.element(submit).toBeEnabled();
  await userEvent.click(submit);
  await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
    target: {
      alias: "192.0.2.10",
      hostname: "192.0.2.10",
      username: "root",
      port: 8089,
    },
    expectedHostname: "192.0.2.10",
  });
  expect(mocks.connectSshEnvironment.mock.calls[0]![0]).not.toHaveProperty("password");
  expect(installSshPublicKey).not.toHaveBeenCalled();
});
