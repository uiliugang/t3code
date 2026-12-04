import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { retainThreadOverlaysForThread } from "./chat/threadOverlayRetention";
import { toastManager } from "./ui/toast";
import { projectEnvironment } from "../state/projects";
import { openThreadWorkspaceDialog } from "../state/threadWorkspace";

const scopes = vi.hoisted(() => ({
  moveWorkspace: vi.fn(),
  readFilesystem: vi.fn(),
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.moveThreadWorkspace
      ? scopes.moveWorkspace
      : async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: {} },
          settings: { addProjectBaseDirectory: "/workspace/" },
        },
      },
      {
        environmentId: "remote",
        label: "Remote",
        connection: { phase: "connected" },
        entry: { target: { _tag: "SavedConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: {} },
          settings: { addProjectBaseDirectory: "/remote/" },
        },
      },
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: (environmentId: EnvironmentId | null) => {
    scopes.readFilesystem(environmentId);
    return { canReadFiles: true, isPending: false, error: null };
  },
}));

const threadA = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
const threadB = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("other-thread"));
const folderField = () => page.getByPlaceholder("Choose a workspace folder");

it("browses folders on the thread's environment", async () => {
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const remoteThread = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("thread"));
  await act(() => openThreadWorkspaceDialog(remoteThread, "project-directory"));
  await expect.element(folderField()).toBeVisible();
  expect(scopes.readFilesystem).toHaveBeenLastCalledWith(remoteThread.environmentId);
});

it("closes the picker when leaving its thread and reports a later save failure in a toast", async () => {
  using toast = vi.spyOn(toastManager, "add");
  const { promise, resolve } = Promise.withResolvers<unknown>();
  scopes.moveWorkspace.mockReset().mockReturnValue(promise);
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openThreadWorkspaceDialog(threadA, "project-directory"));
  await folderField().fill("/workspace/renamed");
  await userEvent.keyboard("{Enter}");
  expect(scopes.moveWorkspace).toHaveBeenCalledOnce();

  await act(() => retainThreadOverlaysForThread(scopedThreadKey(threadB)));
  await expect.element(folderField()).not.toBeInTheDocument();
  await act(() => resolve({ _tag: "Failure", cause: Cause.fail(new Error("Folder is missing")) }));

  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "error", description: "Folder is missing" }),
  );
});
