import {
  DEFAULT_CLIENT_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
} from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { type ReactNode, use, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, fakeTimers, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { DockedPickerContext, ProviderModelPicker } from "./ProviderModelPicker";

it("keeps each registry image when adding a model from another ACP agent", async () => {
  const icons = [
    "https://cdn.agentclientprotocol.com/registry/icons/picker-explicit.svg",
    "https://cdn.agentclientprotocol.com/registry/v1/latest/picker-by-id.svg",
  ];
  const cache = await caches.open("t3-acp-registry-icons-v1");
  await using _cachedIcons = {
    async [Symbol.asyncDispose]() {
      await Promise.all(icons.map((url) => cache.delete(url)));
    },
  };
  for (const [index, url] of icons.entries()) {
    await cache.put(
      url,
      new Response(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${11 + index * 6}" height="10"><path d="M0 0h10v10H0z"/></svg>`,
        { headers: { "content-type": "image/svg+xml" } },
      ),
    );
  }
  const entries = deriveProviderInstanceEntries(
    ["First", "Second"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: `${name} agent`,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  ).map((entry, index) => ({
    ...entry,
    ...(index === 0 ? { acpRegistryIconUrl: icons[0] } : { acpRegistryAgentId: "picker-by-id" }),
  }));
  const first = { instanceId: entries[0]!.instanceId, model: "first" };
  const options = new Map(entries.map((entry) => [entry.instanceId, entry.models]));

  function Picker() {
    const [selection, setSelection] = useState<ReadonlyArray<ModelSelection>>([first]);
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={first.instanceId}
        model={first.model}
        {...(selection.length > 1 ? { selectedModels: selection } : {})}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={options}
        onToggleModel={(instanceId, model) => setSelection([...selection, { instanceId, model }])}
        onInstanceModelChange={(instanceId, model) => setSelection([{ instanceId, model }])}
      />
    );
  }

  await using screen = await render(<Picker />);
  const imageWidths = () =>
    Array.from(
      screen.container.querySelectorAll<HTMLImageElement>("[data-chat-provider-model-picker] img"),
      (image) => image.naturalWidth,
    );
  await vi.waitFor(() => expect(imageWidths()).toEqual([11]));
  await screen.getByRole("button", { name: "First model", exact: true }).click();
  await page.getByRole("button", { name: "Second agent", exact: true }).click();
  await userEvent.keyboard("{Shift>}");
  try {
    await page.getByRole("option", { name: /Second model/ }).click();
  } finally {
    await userEvent.keyboard("{/Shift}");
  }
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(imageWidths()).toEqual([11, 17]));
});

it("keeps a docked picker open after a pick and hands focus to that model's effort", async () => {
  const instanceId = ProviderInstanceId.make("codex");
  let entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      accentColor: "#ffffff",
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
  ]);
  const options = new Map([
    [
      instanceId,
      [
        { slug: "original", name: "Original model" },
        { slug: "second", name: "Second model" },
        { slug: "plain", name: "Plain model" },
        ...Array.from({ length: 5 }, (_, index) => ({
          slug: `sample-${index}`,
          name: `Sample model ${index}`,
          isLegacy: index >= 2,
        })),
      ],
    ],
  ]);
  const otherInstanceId = ProviderInstanceId.make("other-codex");
  entries = [
    ...entries,
    {
      ...entries[0]!,
      instanceId: otherInstanceId,
      displayName: "Other Codex",
      snapshot: {
        ...entries[0]!.snapshot,
        instanceId: otherInstanceId,
        usageLimits: {
          checkedAt: "2026-01-01T00:00:00.000Z",
          windows: [{ id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 28 }],
        },
      },
    },
  ];
  options.set(otherInstanceId, [{ slug: "original", name: "Original model" }]);
  // The last level is the selected one; "plain" has no effort to pick.
  const levels: Record<string, ReadonlyArray<string>> = {
    original: ["Low", "High"],
    second: ["Medium"],
    plain: [],
  };

  function EffortWithUsage({ children }: { children: ReactNode }) {
    const { usage } = use(DockedPickerContext);
    return (
      <>
        <div aria-label="Provider usage">{usage}</div>
        {children}
      </>
    );
  }

  function Picker() {
    const [model, setModel] = useState("original");
    const [activeInstance, setActiveInstance] = useState(instanceId);
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={activeInstance}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={options}
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(instance, selected) => {
          setActiveInstance(instance);
          setModel(selected);
        }}
        effortColumn={
          <EffortWithUsage>
            {(levels[model] ?? []).map((level, index, all) => (
              <button
                key={level}
                type="button"
                role="radio"
                aria-checked={index === all.length - 1}
                data-effort-row
                data-effort-level
              >
                {level}
              </button>
            ))}
          </EffortWithUsage>
        }
      />
    );
  }

  await using screen = await render(<Picker />);
  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder(/Search models\.\.\.|搜索模型…/);
  await expect.element(search).toHaveFocus();

  const list = page.getByRole("listbox").element();
  const scroller = list.firstElementChild as HTMLElement;
  const rowBounds = () =>
    Array.from(list.querySelectorAll('[role="option"]'), (row) => row.getBoundingClientRect());
  await vi.waitFor(() => {
    const rows = rowBounds();
    const { bottom } = scroller.getBoundingClientRect();
    expect(rows).toHaveLength(8);
    expect(rows[5]!.bottom).toBeLessThanOrEqual(bottom + 1);
    expect(rows[6]!.top).toBeGreaterThanOrEqual(bottom - 1);
  });
  const selectedOption = page.getByRole("option", { name: /Original model/ }).element();
  expect(getComputedStyle(selectedOption.querySelector(".font-semibold")!).color).not.toBe(
    "rgb(255, 255, 255)",
  );
  scroller.scrollTop = scroller.scrollHeight;
  expect(rowBounds().at(-1)!.bottom).toBeLessThanOrEqual(scroller.getBoundingClientRect().bottom);
  scroller.scrollTop = 0;

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("radio", { name: "High" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(search).toHaveFocus();

  // The search is one icon until used. Typing opens it over every provider, and Escape closes
  // the search before a second Escape closes the picker.
  await expect
    .element(page.getByRole("button", { name: "Other Codex", exact: true }))
    .toBeVisible();
  await userEvent.type(search, "Other");
  await expect
    .element(page.getByRole("button", { name: "Other Codex", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("option")).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("button", { name: "Other Codex", exact: true }))
    .toBeVisible();
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByRole("option", { name: /Plain model/ })).toBeVisible();

  await page.getByRole("option", { name: /Second model/ }).click();
  await expect.element(page.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await expect
    .element(page.getByLabelText("Provider usage").getByText("Codex", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByLabelText("Provider usage").getByText("Unknown", { exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Other Codex", exact: true }).click();
  await expect
    .element(page.getByLabelText("Provider usage").getByText("Codex", { exact: true }))
    .toBeVisible();
  await page.getByRole("option", { name: /Original model/ }).click();
  await expect
    .element(page.getByLabelText("Provider usage").getByText("Other Codex", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByLabelText("Provider usage").getByText("72%", { exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "Other Codex: 72% weekly remaining" }).click();
  await expect
    .element(page.getByText("Other Codex: 72% weekly remaining", { exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("radio", { name: "High" })).toBeVisible();
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect
    .element(page.getByLabelText("Provider usage").getByText("72%", { exact: true }))
    .toBeVisible();
  await page.getByRole("option", { name: /Second model/ }).click();
  await expect
    .element(page.getByLabelText("Provider usage").getByText("Unknown", { exact: true }))
    .toBeVisible();

  await page.getByRole("option", { name: /Plain model/ }).click();
  await page.getByRole("option", { name: /Second model/ }).click();
  await expect.element(page.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("lists a model reported twice by one provider once, with contiguous jump shortcuts", async () => {
  const instanceId = ProviderInstanceId.make("claude");
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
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
  ]);
  const options = new Map([
    [
      instanceId,
      ["a", "b", "c", "c", "d", "d"].map((slug) => ({
        slug,
        name: `Model ${slug.toUpperCase()}`,
      })),
    ],
  ]);
  const keybindings = compileResolvedKeybindingsConfig(
    ([1, 2, 3, 4, 5, 6] as const).map((index) => ({
      key: `mod+${index}`,
      command: `modelPicker.jump.${index}` as const,
      when: "modelPickerOpen",
    })),
  );

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model="a"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={options}
      keybindings={keybindings}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("option", { name: /Model A/ })).toBeVisible();
  await vi.waitFor(() =>
    expect(
      page
        .getByRole("option")
        .elements()
        .map((row) => [
          row.textContent?.match(/Model [A-Z]/)?.[0],
          row.querySelector("kbd")?.textContent?.slice(-1),
        ]),
    ).toEqual([
      ["Model A", "1"],
      ["Model B", "2"],
      ["Model C", "3"],
      ["Model D", "4"],
    ]),
  );
});

it("opens on the active provider when every favorite belongs to a disabled provider", async () => {
  const entries = deriveProviderInstanceEntries(
    ["Codex", "Claude"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name.toLowerCase()),
      enabled: name === "Codex",
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  );
  const [codex, claude] = entries;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: claude!.instanceId, model: "claude" }],
  });
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };

  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={codex!.instanceId}
      model="codex"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(page.getByRole("option", { name: /Codex model/ })).toBeVisible();
});

it("docks the settings heading under the speed footer", async () => {
  const instanceId = ProviderInstanceId.make("codex");
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    },
  ]);
  const options = new Map([
    [instanceId, [{ slug: "original", name: "Original model", isCustom: false, capabilities: {} }]],
  ]);
  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model="original"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={options}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
      effortColumn={<div aria-label="Levels">Levels</div>}
      footer={<div aria-label="Speed">Speed</div>}
      effortHeader={<div aria-label="Heading">Heading</div>}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  const levels = page.getByLabelText("Levels").element();
  const speed = page.getByLabelText("Speed").element();
  const heading = page.getByLabelText("Heading").element();
  expect(levels.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    speed.getBoundingClientRect().top,
  );
  expect(speed.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    heading.getBoundingClientRect().top,
  );
});

it.each(["en", "zh-CN"] as const)(
  "keeps the touch keyboard down while choosing a provider in %s",
  async (uiLanguage) => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage });
    using _settings = {
      [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
    };
    const entries = deriveProviderInstanceEntries(
      ["Codex", "Claude"].map((name) => ({
        instanceId: ProviderInstanceId.make(name.toLowerCase()),
        driver: ProviderDriverKind.make(name.toLowerCase()),
        enabled: true,
        installed: true,
        version: null,
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
        ],
        slashCommands: [],
        skills: [],
      })),
    );
    const [codex] = entries;
    const matchMedia = window.matchMedia.bind(window);
    using _touch = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      query === "(pointer: coarse)"
        ? ({
            matches: true,
            media: query,
            onchange: null,
            addEventListener: () => {},
            removeEventListener: () => {},
            addListener: () => {},
            removeListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList)
        : matchMedia(query),
    );

    await using screen = await render(
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={codex!.instanceId}
        model="codex"
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
        triggerAriaLabel="Choose model"
        onInstanceModelChange={() => {}}
      />,
    );
    await screen.getByRole("button", { name: "Choose model" }).click();
    const search = page.getByPlaceholder(uiLanguage === "en" ? "Search models..." : "搜索模型…");
    const popup = search.element().closest('[data-slot="popover-popup"]');
    await vi.waitFor(() => expect(document.activeElement).toBe(popup));

    await page.getByRole("button", { name: /^Claude/ }).click();
    await expect.element(page.getByRole("option", { name: /Claude model/ })).toBeVisible();
    await expect.element(search).not.toHaveFocus();
  },
);

it("opens the next provider's tooltip at once while moving down the picker sidebar", async () => {
  const entries = deriveProviderInstanceEntries(
    ["Codex", "Claude"].map((name) => ({
      instanceId: ProviderInstanceId.make(name.toLowerCase()),
      driver: ProviderDriverKind.make(name.toLowerCase()),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        { slug: name.toLowerCase(), name: `${name} model`, isCustom: false, capabilities: {} },
      ],
      slashCommands: [],
      skills: [],
    })),
  );
  const [codex] = entries;
  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={codex!.instanceId}
      model="codex"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  const first = page.getByRole("button", { name: "Codex", exact: true });
  const second = page.getByRole("button", { name: "Claude", exact: true });
  await expect.element(second).toBeVisible();
  using _timers = fakeTimers();
  await userEvent.hover(first);
  await act(() => vi.advanceTimersByTime(600));
  expect(first.element()).toHaveAttribute("data-popup-open");
  await userEvent.hover(second);
  await act(() => vi.advanceTimersByTime(1));
  expect(second.element()).toHaveAttribute("data-popup-open");
});
