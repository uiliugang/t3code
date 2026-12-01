import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, UsageLimitSourceId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";

const updateSettings = vi.hoisted(() => vi.fn());

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({})) as never,
  useUpdateEnvironmentSettings: (() => updateSettings) as never,
}));
vi.mock(import("./SecretSourceInput"), async (original) => ({
  ...(await original()),
  useSecretSources: () => [],
}));

import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";

describe("AddUsageLimitSourceDialog", () => {
  it("adds the hub when Enter is pressed in a field", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    updateSettings.mockClear();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Hub URL"), "https://hub.example.ts.net:8318");
    await userEvent.type(page.getByLabelText("Management key"), "secret-key{Enter}");

    expect(updateSettings).toHaveBeenCalledOnce();
    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "cliproxy-hub.example.ts.net-8318": expect.objectContaining({
          url: "https://hub.example.ts.net:8318",
          managementKey: "secret-key",
        }),
      },
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("saves browser cookie domains on an HTTP quota source", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    updateSettings.mockClear();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Endpoint URL"), "http://uiliugang.ide:8082/v1/usage");
    await userEvent.type(page.getByLabelText("Bearer token (optional)"), "usage-token");
    await userEvent.type(
      page.getByLabelText("Browser cookie domains (optional)"),
      "console.catpaw.sankuai.com, friday.sankuai.com{Enter}",
    );

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "http-uiliugang.ide-8082": expect.objectContaining({
          kind: "http",
          url: "http://uiliugang.ide:8082/v1/usage",
          managementKey: "usage-token",
          cookieDomains: ["console.catpaw.sankuai.com", "friday.sankuai.com"],
        }),
      },
    });
  });

  it("keeps a saved secret when editing without retyping it", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    updateSettings.mockClear();
    const id = UsageLimitSourceId.make("http-api.openai.com");
    const source = {
      kind: "http" as const,
      format: "openaiCosts" as const,
      url: "https://api.openai.com/v1/organization/costs",
      managementKey: "••••••",
      monthlyBudgetUsd: 200,
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        onOpenChange={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    const key = page.getByLabelText("Admin API key");
    await expect.element(key).toHaveValue("");
    await userEvent.type(page.getByLabelText("Label (optional)"), "Codex API{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({
          managementKey: "••••••",
          monthlyBudgetUsd: 200,
        }),
      },
    });
  });

  it("replaces a saved secret when a new key is typed", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    updateSettings.mockClear();
    const id = UsageLimitSourceId.make("http-api.openai.com");
    const source = {
      kind: "http" as const,
      format: "openaiCosts" as const,
      url: "https://api.openai.com/v1/organization/costs",
      managementKey: "••••••",
      monthlyBudgetUsd: 200,
      enabled: true,
    };
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        editing={{ id, source }}
        onOpenChange={vi.fn()}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.type(page.getByLabelText("Admin API key"), "sk-admin-new");
    await userEvent.type(page.getByLabelText("Label (optional)"), "Codex API{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        [id]: expect.objectContaining({ managementKey: "sk-admin-new" }),
      },
    });
  });

  it("configures an OpenAI Costs source with Admin API key and monthly budget", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
    updateSettings.mockClear();
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <AddUsageLimitSourceDialog
        open
        kind="http"
        onOpenChange={onOpenChange}
        environmentId={EnvironmentId.make("local")}
        environmentLabel="This Mac"
        sources={{}}
      />,
    );

    await userEvent.click(page.getByRole("combobox", { name: "Source type" }));
    await userEvent.click(page.getByRole("option", { name: "OpenAI Costs (Codex API)" }));
    await userEvent.type(page.getByLabelText("Admin API key"), "sk-admin-secret");
    await userEvent.clear(page.getByLabelText("Monthly budget (USD)"));
    await userEvent.type(page.getByLabelText("Monthly budget (USD)"), "200");
    await userEvent.type(page.getByLabelText("Label (optional)"), "Codex API{Enter}");

    expect(updateSettings).toHaveBeenCalledWith({
      usageLimitSources: {
        "http-api.openai.com": expect.objectContaining({
          kind: "http",
          format: "openaiCosts",
          url: "https://api.openai.com/v1/organization/costs",
          managementKey: "sk-admin-secret",
          monthlyBudgetUsd: 200,
          label: "Codex API",
        }),
      },
    });
  });
});
