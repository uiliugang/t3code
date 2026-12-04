import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PrivacyModeShell } from "./PrivacyModeShell";

// Frameless desktop windows only move where CSS marks a drag region.
vi.mock(import("../../env"), () => ({ isElectron: true }));

it("reuses the workspace titlebar inset and drag region on desktop", async () => {
  const onExit = vi.fn();
  await using screen = await render(
    <PrivacyModeShell
      currentThreadRef={null}
      onExit={onExit}
      onSelectThread={vi.fn()}
      threads={[]}
    />,
  );

  const title = screen.getByText("Privacy mode").element().parentElement!;
  expect(title.className).toContain("drag-region");
  expect(title.className).toContain("pl-(--workspace-titlebar-content-left)");

  const exits = screen.getByRole("button", { name: "Exit privacy mode" });
  // The main header's button sits inside the drag region but must stay clickable and focusable.
  expect(exits.nth(1).element().closest(".drag-region")).not.toBeNull();
  await userEvent.click(exits.nth(1));
  expect(onExit).toHaveBeenCalledOnce();
});
