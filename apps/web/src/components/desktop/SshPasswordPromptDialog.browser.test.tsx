import type {
  DesktopSshHostKeyPromptRequest,
  DesktopSshPasswordPromptRequest,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SshHostKeyPromptDialog, startSshHostKeyPromptQueue } from "./SshHostKeyPromptDialog";
import { SshPasswordPromptDialog, startSshPasswordPromptQueue } from "./SshPasswordPromptDialog";

function stubPromptBridge() {
  const listeners: Array<(request: DesktopSshPasswordPromptRequest) => void> = [];
  const settledListeners: Array<(requestId: string) => void> = [];
  const bridge = stubGlobal("desktopBridge", {
    onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    onSshPasswordPromptSettled: (listener: (requestId: string) => void) => {
      settledListeners.push(listener);
      return () => settledListeners.splice(settledListeners.indexOf(listener), 1);
    },
    resolveSshPasswordPrompt: async () => undefined,
  });
  return {
    prompt: (requestId: string, destination: string) => {
      for (const listener of listeners) {
        listener({
          requestId,
          destination,
          username: "julius",
          prompt: `julius@${destination}'s password:`,
          expiresAt: "2999-01-01T00:00:00.000Z",
        });
      }
    },
    settle: (requestId: string) => {
      for (const listener of settledListeners) listener(requestId);
    },
    [Symbol.dispose]: () => bridge[Symbol.dispose](),
  };
}

it("drops a prompt the desktop ended, whether it is on screen or still waiting", async () => {
  using bridge = stubPromptBridge();
  const stopQueue = startSshPasswordPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using screen = await render(<SshPasswordPromptDialog />);

  bridge.prompt("ssh-1", "first-host");
  bridge.prompt("ssh-1", "first-host");
  bridge.prompt("ssh-2", "second-host");
  bridge.prompt("ssh-3", "third-host");
  await expect.element(screen.getByText("julius@first-host")).toBeVisible();

  // ssh-2 ended while it waited behind ssh-1, and ssh-1 ended on screen.
  bridge.settle("ssh-2");
  bridge.settle("ssh-1");
  await expect.element(screen.getByText("julius@third-host")).toBeVisible();

  bridge.settle("ssh-3");
  await expect.element(screen.getByText("SSH verification required")).not.toBeInTheDocument();
});

it("displays changed SSH host key fingerprints and resolves only on explicit confirmation", async () => {
  const listeners: Array<(request: DesktopSshHostKeyPromptRequest) => void> = [];
  const settledListeners: Array<(requestId: string) => void> = [];
  const resolveSshHostKeyPrompt = vi.fn().mockResolvedValue(undefined);
  using _bridge = stubGlobal("desktopBridge", {
    onSshHostKeyPrompt: (listener: (request: DesktopSshHostKeyPromptRequest) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    onSshHostKeyPromptSettled: (listener: (requestId: string) => void) => {
      settledListeners.push(listener);
      return () => settledListeners.splice(settledListeners.indexOf(listener), 1);
    },
    resolveSshHostKeyPrompt,
  });
  const stopQueue = startSshHostKeyPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using _screen = await render(<SshHostKeyPromptDialog />);

  for (const listener of listeners) {
    listener({
      requestId: "hk-1",
      host: "192.0.2.10",
      port: 8089,
      knownHostsPattern: "[192.0.2.10]:8089",
      status: "mismatch",
      existingFingerprints: [
        { keyType: "ECDSA", fingerprint: "SHA256:old-fingerprint", bits: 256 },
      ],
      scannedFingerprints: [{ keyType: "ECDSA", fingerprint: "SHA256:new-fingerprint", bits: 256 }],
      expiresAt: "2999-01-01T00:00:00.000Z",
    });
  }

  await expect.element(page.getByText("SHA256:old-fingerprint")).toBeVisible();
  await expect.element(page.getByText("SHA256:new-fingerprint")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Replace key and continue" }));
  expect(resolveSshHostKeyPrompt).toHaveBeenCalledWith("hk-1", true);
});

it("shows the install public key option for regular tunnel password prompts and submits it", async () => {
  const listeners: Array<(request: DesktopSshPasswordPromptRequest) => void> = [];
  const resolveSshPasswordPrompt = vi.fn().mockResolvedValue(undefined);
  using _bridge = stubGlobal("desktopBridge", {
    installSshPublicKey: vi.fn(),
    onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => {
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
    onSshPasswordPromptSettled: () => () => undefined,
    resolveSshPasswordPrompt,
  });
  const stopQueue = startSshPasswordPromptQueue();
  using _queue = { [Symbol.dispose]: stopQueue };
  await using screen = await render(<SshPasswordPromptDialog />);

  for (const listener of listeners) {
    listener({
      requestId: "ssh-runtime-1",
      destination: "192.0.2.10",
      hostname: "192.0.2.10",
      username: "root",
      port: 8089,
      prompt: "Enter the SSH password or verification code for root@192.0.2.10.",
      expiresAt: "2999-01-01T00:00:00.000Z",
      canInstallPublicKey: true,
    });
  }

  const checkbox = screen.getByRole("checkbox", {
    name: /Install local SSH public key after sign-in/,
  });
  await expect.element(checkbox).toBeVisible();
  await expect.element(checkbox).toBeChecked();
  await page.getByLabelText("SSH password").fill("workspace-token");
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  await vi.waitFor(() =>
    expect(resolveSshPasswordPrompt).toHaveBeenCalledWith("ssh-runtime-1", "workspace-token", {
      installPublicKey: true,
    }),
  );
});
