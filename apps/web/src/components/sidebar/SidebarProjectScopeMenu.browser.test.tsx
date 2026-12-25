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
) {
  return (
    <RegistryContext value={registry}>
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
    </RegistryContext>
  );
}

it("reflects live environment online state on the scope trigger and inside the dropdown", async () => {
  using stack = new DisposableStack();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const onChange = vi.fn();

  await using screen = await render(
    renderScopeMenu(createConnectedRegistry(stack, [laptop, server]), new Set(), onChange),
  );
  const trigger = screen.getByRole("combobox", { name: "All projects", exact: true });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().querySelector('[data-environment-status="online"]')?.textContent).toBe(
    "",
  );

  await screen.rerender(
    renderScopeMenu(createConnectedRegistry(stack, [laptop]), new Set(), onChange),
  );
  expect(trigger.element().querySelector('[data-environment-status="partial"]')?.textContent).toBe(
    "1/2",
  );

  await trigger.click();
  await page.getByRole("button", { name: "All environments" }).click();
  await expect.element(page.getByText("1/2 online")).toBeVisible();
  await expect.element(page.getByRole("checkbox", { name: "Laptop" })).toBeVisible();
  await expect.element(page.getByRole("checkbox", { name: "Server" })).toBeVisible();
  expect(
    page
      .getByRole("checkbox", { name: "Laptop" })
      .element()
      .closest("label")
      ?.getAttribute("data-environment-connected"),
  ).toBe("true");
  expect(
    page
      .getByRole("checkbox", { name: "Server" })
      .element()
      .closest("label")
      ?.getAttribute("data-environment-connected"),
  ).toBe("false");

  await screen.rerender(renderScopeMenu(createConnectedRegistry(stack, []), new Set(), onChange));
  expect(trigger.element().querySelector('[data-environment-status="offline"]')?.textContent).toBe(
    "Offline",
  );
  await expect.element(page.getByText("0/2 online")).toBeVisible();

  await page.getByRole("checkbox", { name: "Server" }).click();
  expect(onChange).toHaveBeenCalledWith(new Set([server]));
});

it("shows filtered online count on the scope trigger when filtering environments", async () => {
  using stack = new DisposableStack();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });

  await using screen = await render(
    renderScopeMenu(createConnectedRegistry(stack, [laptop, server]), new Set([server])),
  );
  const trigger = screen.getByRole("combobox", { name: "All projects · Laptop", exact: true });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().querySelector('[data-environment-status="online"]')?.textContent).toBe(
    "1/2",
  );
});
