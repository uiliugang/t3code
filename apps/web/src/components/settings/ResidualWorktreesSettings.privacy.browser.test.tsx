import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { privacyThreadAlias } from "../../privacy/privacyDisplay";
import { setPrivacyModeEnabled } from "../../privacy/privacyMode";
import { ResidualWorktreesSettings } from "./ResidualWorktreesSettings";

const { realTitle, threadIdValue } = vi.hoisted(() => ({
  realTitle: "SENTINEL RESIDUAL THREAD TITLE",
  threadIdValue: "linked-thread",
}));

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make(threadIdValue);
const alias = privacyThreadAlias({ environmentId, id: threadId });

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: {
      directories: [
        {
          id: "leftover-1",
          fingerprint: "fingerprint-1",
          path: "/projects/leftover",
          kind: "worktree",
          bytes: null,
          threads: [{ id: threadIdValue, title: realTitle, deleted: false }],
          reason: null,
        },
      ],
      results: [],
    },
    isPending: false,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: () => true,
}));
vi.mock(import("../../state/server"), async (importOriginal) => ({
  ...(await importOriginal()),
  serverEnvironment: {
    residualWorktrees: () => ({}),
    removeResidualWorktrees: { permissionAtom: () => ({}) },
  } as never,
}));

it("shows an alias for a linked thread while keeping the leftover path", async () => {
  using _cleanup = {
    [Symbol.dispose]: () => setPrivacyModeEnabled(false),
  };
  setPrivacyModeEnabled(true);
  await using screen = await render(<ResidualWorktreesSettings environmentId={environmentId} />);

  await screen.getByRole("button", { name: "Clean historical leftovers" }).click();

  expect(screen.container.textContent).not.toContain(realTitle);
  expect(screen.container.textContent).toContain(alias);
  expect(screen.container.textContent).toContain("/projects/leftover");
});
