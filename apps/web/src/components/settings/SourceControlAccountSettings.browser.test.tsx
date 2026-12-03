import { DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SourceControlAccountSettings } from "./SourceControlAccountSettings";
import { DiscoveryItemRow } from "./SourceControlSettings";

it("announces the account only while its name is revealed", async () => {
  const definition = sourceControlClients.find("github");
  if (!definition?.credentials) throw new Error("GitHub credentials are required for this test");
  const account = "demo-user";
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SourceControlAccountSettings
        environmentId={EnvironmentId.make("account-visibility-test")}
        definition={definition}
        credentials={definition.credentials}
        auth={{
          status: "authenticated",
          account: Option.some(account),
          host: Option.some("github.com"),
          detail: Option.none(),
          accounts: [{ host: "github.com", account, active: true, authenticated: true }],
        }}
        onSaved={vi.fn()}
      />
    </AppAtomRegistryProvider>,
  );
  const reveal = screen.getByRole("button", { name: "Reveal GitHub accounts", exact: true });
  const hide = screen.getByRole("button", { name: "Hide GitHub accounts", exact: true });
  const login = screen.getByText(account, { exact: true });
  await expect.element(reveal).toHaveAttribute("aria-pressed", "false");
  await expect.element(login).not.toBeInTheDocument();
  await userEvent.click(reveal);

  await expect.element(hide).toHaveAttribute("aria-pressed", "true");
  await expect.element(login).toBeVisible();
  expect(login.element().closest('[aria-hidden="true"]')).toBeNull();
  await userEvent.click(hide);

  await expect.element(reveal).toHaveAttribute("aria-pressed", "false");
  await expect.element(login).not.toBeInTheDocument();
});

it("names the Git availability switch in the UI language", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "zh-CN" });
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };
  await using screen = await render(
    <DiscoveryItemRow
      item={{
        kind: "git",
        implemented: true,
        label: "Git",
        status: "available",
        version: Option.some("2.47.0"),
        installHint: "Install Git",
        detail: Option.none(),
      }}
    />,
    { locale: "zh" },
  );
  await expect.element(screen.getByRole("switch")).toHaveAccessibleName("Git 可用性");
});
