import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

import { PreviewMoreMenu, type PreviewMoreMenuActions } from "./PreviewMoreMenu";

const actions = (): PreviewMoreMenuActions => ({
  hardReload: vi.fn(),
  setColorScheme: vi.fn(),
  zoomIn: vi.fn(),
  zoomOut: vi.fn(),
  resetZoom: vi.fn(),
  clearCookies: vi.fn(),
  clearCache: vi.fn(),
});

const menu = (overrides: {
  readonly canResize?: boolean;
  readonly canSetColorScheme?: boolean;
}) => (
  <PreviewMoreMenu
    enabled
    actions={actions()}
    zoomFactor={1}
    colorScheme="system"
    deviceToolbarVisible={false}
    onToggleDeviceToolbar={() => {}}
    nativePictureInPicture={false}
    profileName={undefined}
    {...overrides}
  />
);

const openMenu = () => userEvent.click(page.getByRole("button", { name: "Preview menu" }));

describe("PreviewMoreMenu capabilities", () => {
  it("shows resize and appearance controls when the capability list is missing", async () => {
    await using _screen = await render(menu({}));
    await openMenu();

    await expect.element(page.getByRole("menuitem", { name: "Show device toolbar" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Appearance" })).toBeVisible();
  });

  it("hides the device toolbar without resize support", async () => {
    await using _screen = await render(menu({ canResize: false }));
    await openMenu();

    expect(page.getByRole("menuitem", { name: "Show device toolbar" }).query()).toBeNull();
    await expect.element(page.getByRole("menuitem", { name: "Appearance" })).toBeVisible();
  });

  it("hides appearance without color scheme support", async () => {
    await using _screen = await render(menu({ canSetColorScheme: false }));
    await openMenu();

    await expect.element(page.getByRole("menuitem", { name: "Show device toolbar" })).toBeVisible();
    expect(page.getByRole("menuitem", { name: "Appearance" }).query()).toBeNull();
  });
});
