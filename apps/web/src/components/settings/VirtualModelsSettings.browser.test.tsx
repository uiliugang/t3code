import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { VirtualModelsSettings } from "./VirtualModelsSettings";

const envId = EnvironmentId.make("env-1");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

const providers: ServerProvider[] = [
  {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-09T00:00:00.000Z",
    models: [
      { slug: "gpt-5.4-mini", name: "GPT-5.4 Mini", isCustom: false, capabilities: null },
      {
        slug: "deepseek-v4.1-flash",
        name: "deepseek-v4.1-flash",
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-09T00:00:00.000Z",
    models: [
      { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", isCustom: false, capabilities: null },
    ],
    slashCommands: [],
    skills: [],
  },
];

const updateMock = vi.fn((_patch, options?: { onSaved?: () => void }) => {
  options?.onSaved?.();
});

const settings: UnifiedSettings = {
  ...DEFAULT_UNIFIED_SETTINGS,
  virtualModels: {
    textGenerationModelSelection: {
      binding: { instanceId: codexId, model: "deepseek-v4.1-flash" },
    },
    defaultModelSelection: {
      binding: { instanceId: claudeId, model: "claude-haiku-4-5" },
    },
  },
};

vi.mock(import("../../hooks/useUiTranslation"), async () => {
  const { translateUi } = await import("@t3tools/shared/uiLocale");
  return { useUiTranslation: () => translateUi.bind(null, "zh-CN") };
});

vi.mock(import("../../hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentSettings: ((_id: unknown, selector?: (s: UnifiedSettings) => unknown) =>
      selector ? selector(settings) : settings) as typeof actual.useEnvironmentSettings,
    useUpdateEnvironmentSettings: () => updateMock as never,
  };
});

it("edits fallback model and primary error cooldown on the text generation virtual model", async () => {
  updateMock.mockClear();
  await page.viewport(1024, 768);
  await using _screen = await render(
    <div className="p-6">
      <VirtualModelsSettings environmentId={envId} providers={providers} readOnly={false} />
    </div>,
  );

  await userEvent.click(page.getByRole("button", { name: /文本生成/ }));
  await userEvent.click(page.getByRole("menuitem", { name: "编辑" }));

  await expect.element(page.getByRole("heading", { name: "编辑绑定" })).toBeVisible();
  await expect.element(page.getByText("主模型", { exact: true })).toBeVisible();
  await expect.element(page.getByText("备用模型", { exact: true })).toBeVisible();
  await expect.element(page.getByLabelText("主模型出错停用时间（秒）")).toHaveValue("60");

  // Pick the same model as primary -> shows validation error.
  await userEvent.click(page.getByRole("button", { name: /当前会话模型/ }));
  await userEvent.click(page.getByRole("option", { name: /deepseek-v4\.1-flash/ }));
  await expect.element(page.getByRole("alert")).toHaveTextContent("备用模型不能与主模型相同。");

  // Pick a distinct fallback model, then verify clear resets it and pick again.
  await userEvent.click(page.getByRole("button", { name: /deepseek-v4\.1-flash/ }).last());
  await userEvent.click(page.getByRole("option", { name: /GPT-5\.4 Mini/ }));
  await userEvent.click(page.getByRole("button", { name: "清除备用模型" }));
  await expect.element(page.getByRole("button", { name: /当前会话模型/ })).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: /当前会话模型/ }));
  await userEvent.click(page.getByRole("option", { name: /GPT-5\.4 Mini/ }));

  // Clearing the cooldown surfaces the integer validation instead of silently truncating.
  const cooldownInput = page.getByLabelText("主模型出错停用时间（秒）");
  await userEvent.clear(cooldownInput);
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("请输入 0 到 86400 之间的整数秒数。");
  await expect.element(page.getByRole("button", { name: "保存绑定" })).toBeDisabled();

  // Update cooldown seconds to 120.
  await userEvent.type(cooldownInput, "120");

  await userEvent.click(page.getByRole("button", { name: "保存绑定" }));
  expect(updateMock).toHaveBeenCalledWith(
    {
      virtualModels: {
        textGenerationModelSelection: {
          expected: settings.virtualModels?.textGenerationModelSelection,
          save: {
            binding: { instanceId: codexId, model: "deepseek-v4.1-flash" },
            fallbackBinding: { instanceId: codexId, model: "gpt-5.4-mini" },
            errorCooldownSeconds: 120,
          },
        },
      },
    },
    expect.any(Object),
  );
});

it("does not show fallback model and cooldown settings on an agent virtual model", async () => {
  updateMock.mockClear();
  await page.viewport(1024, 768);
  await using _screen = await render(
    <div className="p-6">
      <VirtualModelsSettings environmentId={envId} providers={providers} readOnly={false} />
    </div>,
  );

  await userEvent.click(page.getByRole("button", { name: /默认/ }));
  await userEvent.click(page.getByRole("menuitem", { name: "编辑" }));

  await expect.element(page.getByRole("heading", { name: "编辑绑定" })).toBeVisible();
  await expect.element(page.getByText("备用模型", { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByLabelText("主模型出错停用时间（秒）")).not.toBeInTheDocument();
});
