import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { environmentSummaries } from "../../state/presentation";
import { SidebarProjectScopeMenu } from "./SidebarProjectScopeMenu";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");
const environments = [
  { environmentId: laptop, label: "Laptop" },
  { environmentId: server, label: "Server" },
];

function createConnectedRegistry(stack: DisposableStack, connectedIds: readonly EnvironmentId[]) {
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentSummaries.connectedEnvironmentIdsAtom, connectedIds),
    ],
  });
  registry.mount(environmentSummaries.connectedEnvironmentIdsAtom);
  stack.defer(() => registry.dispose());
  return registry;
}

function renderScopeMenu(
  registry: AtomRegistry.AtomRegistry,
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
  onChange = vi.fn(),
  sidebarWidth = 256,
) {
  return (
    <RegistryContext value={registry}>
      <div data-slot="sidebar-inner" style={{ width: `${sidebarWidth}px`, paddingInline: "8px" }}>
        <SidebarProjectScopeMenu
          environments={environments}
          excludedEnvironmentIds={excludedEnvironmentIds}
          onChangeEnvironmentFilter={onChange}
          scopeGroups={[]}
          scopedProjectGroups={[]}
          projectScopeKeys={[]}
          showProjectEnvironments={false}
          primaryEnvironmentId={laptop}
          environmentMachineById={new Map()}
          keybindings={[]}
          canPinProjectGroup={() => false}
          onToggleProjectGroupPin={() => {}}
          onSetProjectScopeKeys={() => {}}
          onToggleProjectScopeKey={() => {}}
          onOpenProjectSettings={() => {}}
        />
      </div>
    </RegistryContext>
  );
}

it("reflects live environment online state with accessible descriptions on trigger and dropdown", async () => {
  using stack = new DisposableStack();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const onChange = vi.fn();

  await using screen = await render(
    renderScopeMenu(createConnectedRegistry(stack, [laptop, server]), new Set(), onChange),
  );
  const trigger = screen.getByRole("combobox", { name: "All projects", exact: true });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().querySelector("[data-environment-status]")).toBeNull();
  expect(trigger.element()).not.toHaveAttribute("aria-describedby");

  await screen.rerender(
    renderScopeMenu(createConnectedRegistry(stack, [laptop]), new Set(), onChange),
  );
  await expect.element(trigger).toHaveAccessibleDescription("1/2 online");
  expect(trigger.element().querySelector('[data-environment-status="partial"]')?.textContent).toBe(
    "1/2",
  );

  await trigger.click();
  const envToggle = page.getByRole("button", { name: "All environments" });
  await expect.element(envToggle).toHaveAccessibleDescription("1/2 online");
  expect(envToggle.element().querySelector('[data-privacy="project"]')).toBeNull();
  await envToggle.click();
  await expect.element(envToggle.getByText("1/2 online")).toBeVisible();

  const laptopCheckbox = page.getByRole("checkbox", { name: "Laptop" });
  const serverCheckbox = page.getByRole("checkbox", { name: "Server" });
  await expect.element(laptopCheckbox).toHaveAccessibleDescription("This machine Connected");
  await expect.element(serverCheckbox).toHaveAccessibleDescription("Offline");
  expect(
    laptopCheckbox.element().closest("label")?.getAttribute("data-environment-connected"),
  ).toBe("true");
  expect(
    serverCheckbox.element().closest("label")?.getAttribute("data-environment-connected"),
  ).toBe("false");

  await screen.rerender(renderScopeMenu(createConnectedRegistry(stack, []), new Set(), onChange));
  await expect.element(trigger).toHaveAccessibleDescription("Offline");
  expect(trigger.element().querySelector('[data-environment-status="offline"]')?.textContent).toBe(
    "Offline",
  );
  await expect.element(envToggle.getByText("0/2 online")).toBeVisible();

  await serverCheckbox.click();
  expect(onChange).toHaveBeenCalledWith(new Set([server]));
});

it("masks single-environment summary in privacy mode and tracks sidebar width while open", async () => {
  using stack = new DisposableStack();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const registry = createConnectedRegistry(stack, [laptop, server]);

  await using screen = await render(renderScopeMenu(registry, new Set([server]), vi.fn(), 240));
  const trigger = screen.getByRole("combobox", { name: "All projects · Laptop", exact: true });
  await expect.element(trigger).toBeVisible();
  await expect.element(trigger).toHaveAccessibleDescription("1/2 environments · all online");
  expect(trigger.element().querySelector('[data-environment-status="online"]')?.textContent).toBe(
    "1/2",
  );
  expect(
    trigger.element().querySelector('[data-environment-status="online"] .bg-success'),
  ).toBeNull();

  await trigger.click();
  const envToggle = page.getByRole("button", { name: "Laptop" });
  await expect.element(envToggle).toBeVisible();
  expect(envToggle.element().querySelector('[data-privacy="project"]')?.textContent).toBe("Laptop");

  const readPopupShellWidth = () =>
    Math.round(
      document
        .querySelector<HTMLElement>('[data-slot="combobox-popup"]')
        ?.parentElement?.getBoundingClientRect().width ?? 0,
    );
  await vi.waitFor(() => expect(readPopupShellWidth()).toBe(224));

  await screen.rerender(renderScopeMenu(registry, new Set([server]), vi.fn(), 300));
  await vi.waitFor(() => expect(readPopupShellWidth()).toBe(284));
});
