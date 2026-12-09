import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

function MultiSelectPicker() {
  const [model, setModel] = useState("original");
  const [selectedModels, setSelectedModels] = useState<
    ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }> | undefined
  >(undefined);

  const toggleModel = (targetInstanceId: ProviderInstanceId, targetModel: string) => {
    const current = selectedModels ?? [{ instanceId, model }];
    const exists = current.some(
      (selection) => selection.instanceId === targetInstanceId && selection.model === targetModel,
    );
    const next = exists
      ? current.filter(
          (selection) =>
            !(selection.instanceId === targetInstanceId && selection.model === targetModel),
        )
      : [...current, { instanceId: targetInstanceId, model: targetModel }];
    if (next.length > 1) {
      setSelectedModels(next);
    } else {
      setSelectedModels(undefined);
      setModel(next[0]?.model ?? model);
    }
  };

  return (
    <>
      <output aria-label="Selected models">
        {(selectedModels ?? [{ instanceId, model }]).map((selection) => selection.model).join(",")}
      </output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        {...(selectedModels ? { selectedModels } : {})}
        onToggleModel={toggleModel}
        getModelDisabledReason={(_, model) =>
          model === "disabled" ? "Disabled model in this test" : null
        }
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
                { slug: "third", name: "Third model" },
                { slug: "disabled", name: "Disabled model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => {
          setSelectedModels(undefined);
          setModel(selected);
        }}
      />
    </>
  );
}

it("toggles multiple models with Shift, Command, or Control on click and Enter", async () => {
  await using screen = await render(<MultiSelectPicker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder(/Search models\.\.\.|搜索模型…/);
  const selected = screen.getByRole("status", { name: "Selected models" });
  const originalOption = page.getByRole("option", { name: /Original model/ });
  const targetOption = page.getByRole("option", { name: /Target model/ });
  const thirdOption = page.getByRole("option", { name: /Third model/ });
  const disabledOption = page.getByRole("option", { name: /Disabled model/ });

  await expect.element(targetOption).toBeVisible();
  await expect.element(selected).toHaveTextContent("original");

  // Command-click adds a model while keeping the picker open.
  await targetOption.click({ modifiers: ["Meta"] });
  await expect.element(selected).toHaveTextContent("original,target");
  await expect.element(search).toBeVisible();

  // Shift-click adds another model.
  await thirdOption.click({ modifiers: ["Shift"] });
  await expect.element(selected).toHaveTextContent("original,target,third");
  await expect.element(search).toBeVisible();

  // Command-click on an already selected model removes it.
  await targetOption.click({ modifiers: ["Meta"] });
  await expect.element(selected).toHaveTextContent("original,third");

  // Platform primary modifier click (Command on macOS, Control on Windows/Linux) also toggles.
  const primaryModifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await thirdOption.click({ modifiers: [primaryModifier] });
  await expect.element(selected).toHaveTextContent("original");

  // Command-click on the only selected model keeps it selected and the picker open.
  await search.fill("Original");
  await expect.element(search).toHaveFocus();
  await originalOption.click({ modifiers: ["Meta"] });
  await expect.element(selected).toHaveTextContent("original");
  await expect.element(search).toBeVisible();
  await expect.element(search).toHaveFocus();

  // Command+Enter toggles the highlighted model from search.
  await search.fill("Target");
  await expect.element(thirdOption).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(targetOption).toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  await expect.element(selected).toHaveTextContent("original,target");
  await expect.element(search).toBeVisible();

  // Control+Enter toggles it back off.
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(selected).toHaveTextContent("original");
  await expect.element(search).toBeVisible();

  // Shift+Enter adds it back, keeping the multi-model selection.
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(selected).toHaveTextContent("original,target");
  await expect.element(search).toBeVisible();

  // A regular click on a selected model leaves multi-select, keeps only that model, and closes.
  await targetOption.click();
  await expect.element(selected).toHaveTextContent("target");
  await expect.element(search).not.toBeInTheDocument();

  // A disabled model cannot join the multi-selection.
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await search.fill("Disabled");
  await expect.element(disabledOption).toBeVisible();
  await expect.element(disabledOption).toHaveAttribute("aria-disabled", "true");
  // Playwright refuses to click a disabled control, so dispatch the modified click directly.
  await act(() =>
    disabledOption
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })),
  );
  await expect.element(selected).toHaveTextContent("target");
  await expect.element(search).toBeVisible();
});

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder(/Search models\.\.\.|搜索模型…/);
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});
