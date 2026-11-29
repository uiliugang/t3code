import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { SIDEBAR_PREFERENCES_KEY } from "./sidebar/sidebarPreferences";
import { SidebarSearchResultRow } from "./sidebar/SidebarThreadRow";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("shows the titled preview inside and outside search results from a collapsed folder", async () => {
  await page.viewport(1400, 900);
  const [first, second] = [threadWithHistory("visible", 1), threadWithHistory("search-target", 1)];
  using _environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const folder = page.getByRole("button", { name: /^render/ });
  await expect.element(folder).toHaveAttribute("aria-expanded", "true");
  // A removed row fades out as a clone without its test id, so match the live row only.
  const secondRow = page.getByTestId("sidebar-row-folder").filter({ hasText: second.title });
  await expect.element(secondRow).toBeInTheDocument();
  // The shift guard drops pointer presses on a row that appeared under 500ms ago; keys pass.
  folder.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(secondRow).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Search threads", exact: true }).click();
  await userEvent.fill(page.getByRole("combobox", { name: "Search threads" }), "search-target");
  const result = page.getByRole("option", { name: /Thread search-target/ });
  await expect.element(result).toBeVisible();
  const bounds = result.element().getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", -100, 100)),
  };
  await act(() => {
    result.element().dispatchEvent(pointer("pointerdown", bounds.x + 10, bounds.y + 10));
    document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10));
  });
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", -100, 100)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() => document.dispatchEvent(pointer("pointermove", bounds.x + 30, bounds.y + 10)));
  await vi.waitFor(() => {
    expect(
      document.querySelector('body > div[aria-hidden="true"].pointer-events-none')?.textContent,
    ).toBe(second.title);
  });
  await act(() =>
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })),
  );
  await vi.waitFor(() => {
    expect(document.querySelector('body > div[aria-hidden="true"].pointer-events-none')).toBeNull();
  });
});

it("keeps focus in the search box when a click picks a search result", async () => {
  const onSelect = vi.fn();
  await using screen = await render(
    <>
      <input aria-label="Search threads" />
      <ul role="listbox">
        <SidebarSearchResultRow
          isSettled={false}
          thread={makeThreadFixture({ title: "Invoice export" })}
          project={null}
          projectDisplayName={null}
          environmentLabel={null}
          environmentMachine="server"
          providerEntryByInstanceId={new Map()}
          isHighlighted={false}
          isRouteActive={false}
          resultId="result-0"
          searchMatch={null}
          searchQuery="invoice"
          onHighlight={() => {}}
          onSelect={onSelect}
          onContextMenu={() => {}}
          onFileDropThreads={() => {}}
        />
      </ul>
    </>,
  );
  const search = screen.getByRole("textbox", { name: "Search threads" });
  await userEvent.click(search);
  await userEvent.click(screen.getByRole("option"));
  expect(onSelect).toHaveBeenCalledOnce();
  // A focused result would take focus from the search box, and its recovery scrolls the list.
  await expect.element(search).toHaveFocus();
});

it("persists shortcut drag order without opening the destination and supports keyboard cancellation", async () => {
  await page.viewport(1400, 900);
  using cleanup = new DisposableStack();
  cleanup.defer(() => removeLocalStorageItem(SIDEBAR_PREFERENCES_KEY));
  localStorage.setItem(
    SIDEBAR_PREFERENCES_KEY,
    JSON.stringify({
      shortcuts: ["requirements", "settings", "usage", "inbox"],
      settled: false,
      archived: false,
    }),
  );
  const first = threadWithHistory("shortcut-order", 1);
  using _environment = installFakeEnvironment([first], {
    capabilities: { pendingHumanActions: true },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    uiLanguage: "en",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const list = page.getByRole("list", { name: "Sidebar shortcuts" });
  const inbox = list.getByRole("button", { name: "Waiting for me" });
  await expect.element(inbox).toBeVisible();
  const order = () =>
    [...list.element().querySelectorAll("[data-shortcut]")].map((node) =>
      node.getAttribute("data-shortcut"),
    );
  const savedOrder = () => JSON.parse(localStorage.getItem(SIDEBAR_PREFERENCES_KEY)!).shortcuts;
  expect(order()).toEqual(["requirements", "settings", "usage", "inbox"]);
  const initialPath = router.state.location.pathname;
  const source = inbox.element().getBoundingClientRect();
  const target = list
    .getByRole("button", { name: "Requirements board" })
    .element()
    .getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      pointerType: "mouse",
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: x,
      clientY: y,
    });
  using _release = {
    [Symbol.dispose]: () => document.dispatchEvent(pointer("pointerup", -100, 100)),
  };
  await act(() => {
    inbox.element().dispatchEvent(pointer("pointerdown", source.x + 15, source.y + 15));
    document.dispatchEvent(pointer("pointermove", source.x + 5, source.y + 15));
  });
  await expect.element(inbox).toHaveAttribute("aria-pressed", "true");
  await act(() => document.dispatchEvent(pointer("pointermove", target.x + 15, target.y + 15)));
  await act(() => document.dispatchEvent(pointer("pointerup", target.x + 15, target.y + 15)));
  await vi.waitFor(() => expect(order()).toEqual(["inbox", "requirements", "settings", "usage"]));
  expect(savedOrder()).toEqual(order());
  expect(router.state.location.pathname).toBe(initialPath);
  await expect
    .element(page.getByRole("dialog", { name: "Waiting for me" }))
    .not.toBeInTheDocument();

  inbox.element().focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.keyboard("{Escape}");
  expect(savedOrder()).toEqual(["inbox", "requirements", "settings", "usage"]);
  await expect.element(inbox).toHaveFocus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowRight}");
  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect(order()).toEqual(["requirements", "inbox", "settings", "usage"]));
  expect(savedOrder()).toEqual(order());
  await expect.element(inbox).toHaveFocus();
  await expect
    .element(page.getByRole("dialog", { name: "Waiting for me" }))
    .not.toBeInTheDocument();

  await page.getByRole("button", { name: "Sidebar shortcuts", exact: true }).click();
  const pin = page.getByRole("menuitemcheckbox", { name: "Waiting for me" });
  await pin.click();
  expect(order()).toEqual(["requirements", "settings", "usage"]);
  await pin.click();
  expect(order()).toEqual(["requirements", "settings", "usage", "inbox"]);
  expect(savedOrder()).toEqual(order());
  await userEvent.keyboard("{Escape}");
  inbox.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("dialog", { name: "Waiting for me" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(inbox).toHaveFocus();
});
