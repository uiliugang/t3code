import { DEFAULT_UNIFIED_SETTINGS, EnvironmentId, type UnifiedSettings } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { DaxiangApprovalSettings } from "./DaxiangApprovalSettings";
import { DaxiangSettings } from "./DaxiangSettings";
import "~/index.css";

const commandSpy = vi.fn(async () => ({
  _tag: "Success",
  value: { threadId: "private-browser:login", tabId: "login-home" },
}));

vi.mock(import("~/state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const configs = new Map([
    ["daxiang-settings", { environment: { capabilities: { daxiangApprovalBrowserLogin: true } } }],
  ]);
  const allowed = Atom.make(true);
  return {
    environmentServerConfigsAtom: Atom.make(configs),
    serverEnvironment: {
      updateSettings: { permissionAtom: () => allowed },
      mutateDaxiangApproval: { permissionAtom: () => allowed },
      daxiangApproval: () => null,
    },
  } as unknown as typeof import("~/state/server");
});

vi.mock("~/hooks/useSettings", () => ({
  useEnvironmentSettings: (
    _environment: EnvironmentId,
    select: (settings: UnifiedSettings) => unknown,
  ) => select(DEFAULT_UNIFIED_SETTINGS),
}));
vi.mock(import("~/hooks/useUiTranslation"), () => ({ useUiTranslation: () => (text) => text }));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => ({ refresh() {} }) }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => commandSpy,
}));
vi.mock(import("~/browser/ServerBrowserSurface"), () => ({
  ServerBrowserSurface: ({ tabId, onPopup, onGone }) => (
    <div>
      <span>{tabId}</span>
      <button onClick={() => onPopup?.("sso-popup")}>Open SSO popup</button>
      <button onClick={onGone}>Close browser tab</button>
    </div>
  ),
}));

it("returns to the login page when the SSO popup closes", async () => {
  await using screen = await render(
    <DaxiangApprovalSettings environmentId={EnvironmentId.make("daxiang-settings")} />,
    { router: "/settings/meituan" },
  );
  await userEvent.click(screen.getByRole("button", { name: "Import DaXiang login" }));
  const dialog = page.getByRole("dialog", { name: "DaXiang sign-in" });
  await expect.element(dialog.getByText("login-home")).toBeVisible();
  await act(() =>
    (dialog.getByRole("button", { name: "Open SSO popup" }).element() as HTMLElement).click(),
  );
  await expect.element(dialog.getByText("sso-popup")).toBeVisible();
  await act(() =>
    (dialog.getByRole("button", { name: "Close browser tab" }).element() as HTMLElement).click(),
  );
  await expect.element(dialog.getByText("login-home")).toBeVisible();
});

it("disables DaXiang credentials and approval monitor switches when DaXiang is disabled", async () => {
  commandSpy.mockClear();
  await using screen = await render(
    <div>
      <button type="button">Before</button>
      <fieldset disabled>
        <DaxiangSettings
          environmentId={EnvironmentId.make("daxiang-settings")}
          label="Desk"
          disabled
          approvalMonitorSupported
        />
      </fieldset>
      <button type="button">After</button>
    </div>,
    { router: "/settings/meituan" },
  );

  await expect.element(screen.getByLabelText("Client ID")).toBeDisabled();
  await expect.element(screen.getByLabelText("Client Secret")).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Restart listener" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Import DaXiang login" })).toBeDisabled();

  const switches = screen.getByRole("switch").all();
  expect(switches.length).toBeGreaterThan(1);
  for (const toggle of switches) {
    await expect.element(toggle).toHaveAttribute("aria-disabled", "true");
    await expect.element(toggle).toHaveAttribute("data-disabled", "");
    expect((toggle.element() as HTMLElement).tabIndex).toBeLessThan(0);
  }

  const before = screen.getByRole("button", { name: "Before" });
  const after = screen.getByRole("button", { name: "After" });
  (before.element() as HTMLElement).focus();
  await userEvent.tab();
  await expect.element(after).toHaveFocus();

  await act(() => {
    (switches[0]!.element() as HTMLElement).click();
  });
  expect(commandSpy).not.toHaveBeenCalled();
});

it("keeps approval controls inside a narrow settings pane", async () => {
  await using screen = await render(
    <div data-testid="narrow-pane" style={{ width: 280 }}>
      <DaxiangApprovalSettings environmentId={EnvironmentId.make("narrow-daxiang")} />
    </div>,
    { router: "/settings/meituan" },
  );

  const pane = screen.getByTestId("narrow-pane").element();
  expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth);
});
