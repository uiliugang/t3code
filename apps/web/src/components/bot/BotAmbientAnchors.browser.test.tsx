// oxlint-disable t3code/no-mock-soup-in-tests -- renders the ambient entry anchors against mocked aggregated multi-environment Bot data, matching BotMissionDetailsCard.browser.test.tsx.
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type BotPetStyle,
  type BotRouterInboxItem,
  type CanonicalBotEntryPlacement,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, fakeTimers, render } from "../../../test/render";
import { closeBotAmbientSheet, useBotAmbientState } from "./botAmbientStore";
import type { BotPetVisualState } from "./botPetState";
import type { AllEnvironmentsBotData } from "./useAllEnvironmentsBotData";

const ENV_LOCAL = EnvironmentId.make("env:local");
const ENV_REMOTE = EnvironmentId.make("env:remote");

const mockState = vi.hoisted(() => ({
  botData: null as AllEnvironmentsBotData | null,
  allDataCalls: 0,
}));

vi.mock(import("./useAllEnvironmentsBotData"), async (importOriginal) => ({
  ...(await importOriginal()),
  useActiveBotEntryPlacement: () => mockState.botData?.placement ?? null,
  useAllEnvironmentsBotData: () => {
    mockState.allDataCalls += 1;
    return mockState.botData!;
  },
}));

import { BotCornerPet, BotTopbarCapsule } from "./BotAmbientAnchors";
import { BotComposerBadge } from "./BotComposerBadge";
import { BotPetIcon } from "./BotPetIcon";
import { BotPetSprite } from "./BotPetSprite";

function makeInboxItem(overrides: Partial<BotRouterInboxItem> = {}): BotRouterInboxItem {
  return {
    id: "item-1",
    kind: "approval",
    createdAt: "2026-12-27T02:00:00.000Z",
    resolvedAt: null,
    targetThreadId: ThreadId.make("thread:1"),
    targetTitle: "Deploy billing worker",
    laneThreadId: null,
    summary: "Allow command",
    detail: null,
    requestId: null,
    ...overrides,
  };
}

function makeBotData(overrides?: {
  readonly placement?: CanonicalBotEntryPlacement;
  readonly effectivePetStyle?: BotPetStyle;
  readonly visualState?: BotPetVisualState;
  readonly pendingItems?: readonly {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly item: BotRouterInboxItem;
  }[];
  readonly hasDanger?: boolean;
  readonly totalWorkingCount?: number;
  readonly botName?: string;
}): AllEnvironmentsBotData {
  const placement = overrides?.placement ?? "composer_pet";
  const effectivePetStyle = overrides?.effectivePetStyle ?? "dewey";
  const pendingItems = overrides?.pendingItems ?? [];
  const hasDanger = overrides?.hasDanger ?? false;
  const visualState =
    overrides?.visualState ??
    (hasDanger ? "stuck" : pendingItems.length > 0 ? "attention" : "idle");
  const botName = overrides?.botName ?? "Bot";
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    botEnabled: true,
    botName,
    botPetStyle: effectivePetStyle,
    botEntryPlacement: placement,
  };
  const target = {
    environmentId: ENV_LOCAL,
    label: "Local",
    machineKind: "server" as const,
    settings,
    overview: null,
    loading: false,
    botName,
    effectivePetStyle,
  };
  return {
    targets: [target],
    activeTarget: target,
    placement,
    effectivePetStyle,
    visualState,
    aggregated: {
      needsYou: pendingItems.map((entry) => ({
        key: `${entry.environmentId}:${entry.item.id}`,
        environmentId: entry.environmentId,
        environmentLabel: entry.environmentLabel,
        item: entry.item,
      })),
      updates: [],
      totalPendingCount: pendingItems.length,
      totalUpdateCount: 0,
      hasDanger,
      totalRunningLaneCount: overrides?.totalWorkingCount ?? 0,
      byEnvironment: new Map(),
    },
    totalWorkingCount: overrides?.totalWorkingCount ?? 0,
    refreshAll: () => {},
    refreshEnvironment: () => {},
  };
}

function AmbientOpenProbe() {
  const state = useBotAmbientState();
  return <output data-testid="ambient-open">{state.open ? "open" : "closed"}</output>;
}

function withCleanState(): Disposable {
  closeBotAmbientSheet();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  mockState.allDataCalls = 0;
  return {
    [Symbol.dispose]() {
      closeBotAmbientSheet();
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      mockState.allDataCalls = 0;
    },
  };
}

describe("BotPetIcon", () => {
  it("defaults to Hakimi when unoverridden and resolves explicit petStyle over client override", async () => {
    using _cleanup = withCleanState();

    await using defaultScreen = await render(
      <div data-testid="default-hakimi">
        <BotPetIcon visualState="idle" animated interactive />
      </div>,
    );
    const defaultPet = defaultScreen.container.querySelector(
      '[data-testid="default-hakimi"] [data-bot-pet-style]',
    );
    expect(defaultPet?.getAttribute("data-bot-pet-style")).toBe("hakimi");
    expect(
      defaultPet?.querySelector('[data-bot-pet-sprite="true"]')?.getAttribute("data-sprite-rows"),
    ).toBe("11");

    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, botPetStyleOverride: "pixel_cat" });

    await using screen = await render(
      <div>
        <div data-testid="client-override">
          <BotPetIcon visualState="attention" />
        </div>
        <div data-testid="explicit-dewey">
          <BotPetIcon petStyle="dewey" visualState="attention" hideCornerCue />
        </div>
        <div data-testid="explicit-hakimi">
          <BotPetIcon petStyle="hakimi" visualState="idle" animated interactive />
        </div>
      </div>,
    );

    const overridePet = screen.container.querySelector(
      '[data-testid="client-override"] [data-bot-pet-style]',
    );
    const explicitPet = screen.container.querySelector(
      '[data-testid="explicit-dewey"] [data-bot-pet-style]',
    );
    const hakimiPet = screen.container.querySelector(
      '[data-testid="explicit-hakimi"] [data-bot-pet-style]',
    );
    expect(overridePet?.getAttribute("data-bot-pet-style")).toBe("pixel_cat");
    expect(overridePet?.getAttribute("data-bot-pet-state")).toBe("attention");
    expect(explicitPet?.getAttribute("data-bot-pet-style")).toBe("dewey");
    expect(explicitPet?.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(hakimiPet?.getAttribute("data-bot-pet-style")).toBe("hakimi");
    expect(
      hakimiPet?.querySelector('[data-bot-pet-sprite="true"]')?.getAttribute("data-sprite-rows"),
    ).toBe("11");
  });
});

describe("Bot ambient entry anchors", () => {
  it("renders composer_pet by default with aggregated count, privacy-marked micro-bubble, and sheet toggle", async () => {
    using _cleanup = withCleanState();
    mockState.botData = makeBotData({
      placement: "composer_pet",
      effectivePetStyle: "dewey",
      pendingItems: [
        {
          environmentId: ENV_LOCAL,
          environmentLabel: "Local",
          item: makeInboxItem({ id: "i1", targetTitle: "Secret release approval" }),
        },
        {
          environmentId: ENV_REMOTE,
          environmentLabel: "Studio",
          item: makeInboxItem({ id: "i2", targetTitle: "Remote check" }),
        },
      ],
    });

    await using screen = await render(
      <div className="relative pt-16">
        <BotTopbarCapsule environmentId={ENV_LOCAL} />
        <BotComposerBadge hasLeadingShoulder={false} environmentId={ENV_LOCAL} />
        <BotCornerPet environmentId={ENV_LOCAL} />
        <AmbientOpenProbe />
      </div>,
      { router: "/threads/1" },
    );

    await expect.element(screen.getByTestId("bot-composer-badge")).toBeVisible();
    expect(screen.container.querySelector('[data-bot-composer-pet="true"]')).not.toBeNull();
    expect(mockState.allDataCalls).toBe(1);
    expect(screen.container.querySelector('[data-testid="bot-topbar-capsule"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="bot-corner-pet"]')).toBeNull();
    expect(
      screen.container.querySelector('[data-bot-pending-count="2"]')?.textContent?.trim(),
    ).toBe("2");

    const bubble = screen.container.querySelector('[data-bot-micro-bubble="warning"]');
    expect(bubble?.textContent).toContain("Secret release approval");
    expect(bubble?.querySelector('[data-privacy="title"]')?.textContent).toBe(
      "Secret release approval",
    );

    await screen.getByTestId("bot-composer-badge").click();
    await expect.element(screen.getByTestId("ambient-open")).toHaveTextContent("open");
    expect(screen.container.querySelector("[data-bot-micro-bubble]")).toBeNull();
  });

  it("renders topbar_capsule and corner_pet exclusively for their placements and hides all anchors on /bot", async () => {
    using _cleanup = withCleanState();
    mockState.botData = makeBotData({
      placement: "topbar_capsule",
      effectivePetStyle: "pixel_cat",
      hasDanger: true,
      pendingItems: [
        {
          environmentId: ENV_REMOTE,
          environmentLabel: "Studio",
          item: makeInboxItem({
            id: "i-stuck",
            kind: "watchdog_circuit_open",
            targetTitle: "Stalled worker",
          }),
        },
      ],
    });

    await using topbarScreen = await render(
      <div>
        <BotTopbarCapsule environmentId={ENV_LOCAL} />
        <BotComposerBadge hasLeadingShoulder={false} environmentId={ENV_LOCAL} />
        <BotCornerPet environmentId={ENV_LOCAL} />
        <AmbientOpenProbe />
      </div>,
      { router: "/threads/1" },
    );

    const capsule = topbarScreen.getByTestId("bot-topbar-capsule");
    await expect.element(capsule).toBeVisible();
    expect(topbarScreen.container.querySelector('[data-testid="bot-composer-badge"]')).toBeNull();
    expect(topbarScreen.container.querySelector('[data-testid="bot-corner-pet"]')).toBeNull();
    expect(topbarScreen.container.querySelector('[data-privacy="title"]')?.textContent).toBe(
      "Stalled worker",
    );
    await capsule.click();
    await expect.element(topbarScreen.getByTestId("ambient-open")).toHaveTextContent("open");
    closeBotAmbientSheet();

    mockState.botData = makeBotData({
      placement: "corner_pet",
      effectivePetStyle: "dewey",
      visualState: "idle",
    });
    {
      await using cornerScreen = await render(
        <div className="relative h-64 w-96">
          <BotTopbarCapsule environmentId={ENV_LOCAL} />
          <BotComposerBadge hasLeadingShoulder={false} environmentId={ENV_LOCAL} />
          <BotCornerPet environmentId={ENV_LOCAL} narrowBottomOffset={96} />
          <AmbientOpenProbe />
        </div>,
        { router: "/threads/1" },
      );

      await expect.element(cornerScreen.getByTestId("bot-corner-pet")).toBeVisible();
      expect(cornerScreen.container.querySelector("[data-bot-micro-bubble]")).toBeNull();
      await cornerScreen.getByTestId("bot-corner-pet").click();
      await expect.element(cornerScreen.getByTestId("ambient-open")).toHaveTextContent("open");
    }

    await using botRouteScreen = await render(
      <div>
        <BotTopbarCapsule environmentId={ENV_LOCAL} />
        <BotComposerBadge hasLeadingShoulder={false} environmentId={ENV_LOCAL} />
        <BotCornerPet environmentId={ENV_LOCAL} />
      </div>,
      { router: "/bot" },
    );
    expect(botRouteScreen.container.querySelector("[data-bot-anchor]")).toBeNull();

    // Popped-out windows never mount chat Bot anchors or subscribe to aggregated Bot data.
    mockState.allDataCalls = 0;
    const popoutWindow = {} as Window;
    await using popoutScreen = await render(
      <OwnerWindowContext value={popoutWindow}>
        <BotTopbarCapsule environmentId={ENV_LOCAL} />
        <BotComposerBadge hasLeadingShoulder={false} environmentId={ENV_LOCAL} />
        <BotCornerPet environmentId={ENV_LOCAL} />
      </OwnerWindowContext>,
      { router: "/threads/1" },
    );
    expect(popoutScreen.container.querySelector("[data-bot-anchor]")).toBeNull();
    expect(mockState.allDataCalls).toBe(0);
  });

  it("animates BotPetSprite states and handles hover wave, click jump, and cursor look", async () => {
    const fakeSheetUrl =
      "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='1536' height='2288'/>";
    await using screen = await render(
      <div className="p-24">
        <BotPetSprite
          sheetUrl={fakeSheetUrl}
          layout={{ cols: 8, rows: 11 }}
          visualState="idle"
          interactive
          className="size-14"
        />
      </div>,
    );

    const sprite = screen.container.querySelector<HTMLElement>('[data-bot-pet-sprite="true"]');
    expect(sprite).not.toBeNull();
    expect(sprite?.getAttribute("data-sprite-mode")).toBe("idle");
    expect(sprite?.getAttribute("data-sprite-row")).toBe("0");

    // Pointer move to the right of the pet triggers v2 look-direction row 9 col 4 (90° right).
    const rect = sprite!.getBoundingClientRect();
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        clientX: rect.left + rect.width / 2 + 120,
        clientY: rect.top + rect.height / 2,
      }),
    );
    await expect
      .poll(() => ({
        mode: sprite?.getAttribute("data-sprite-mode"),
        row: sprite?.getAttribute("data-sprite-row"),
        col: sprite?.getAttribute("data-sprite-col"),
      }))
      .toEqual({ mode: "look", row: "9", col: "4" });

    // Leaving idle clears the look cell so returning to idle resumes idle instead of a stale gaze.
    await screen.rerender(
      <div className="p-24">
        <BotPetSprite
          sheetUrl={fakeSheetUrl}
          layout={{ cols: 8, rows: 11 }}
          visualState="attention"
          interactive
          className="size-14"
        />
      </div>,
    );
    await expect
      .poll(() => ({
        mode: sprite?.getAttribute("data-sprite-mode"),
        row: sprite?.getAttribute("data-sprite-row"),
      }))
      .toEqual({ mode: "attention", row: "6" });

    await screen.rerender(
      <div className="p-24">
        <BotPetSprite
          sheetUrl={fakeSheetUrl}
          layout={{ cols: 8, rows: 11 }}
          visualState="idle"
          interactive
          className="size-14"
        />
      </div>,
    );
    await expect
      .poll(() => ({
        mode: sprite?.getAttribute("data-sprite-mode"),
        row: sprite?.getAttribute("data-sprite-row"),
      }))
      .toEqual({ mode: "idle", row: "0" });

    // Working briefly follows the cursor (including over children that call stopPropagation),
    // clears lookCell when switching between idle and working, and returns after the shorter timeout.
    {
      using _timers = fakeTimers();
      await screen.rerender(
        <div
          className="p-24"
          onPointerMove={(event) => {
            event.stopPropagation();
          }}
        >
          <BotPetSprite
            sheetUrl={fakeSheetUrl}
            layout={{ cols: 8, rows: 11 }}
            visualState="working"
            interactive
            className="size-14"
          />
          <button type="button" data-testid="stop-prop-target">
            Inner
          </button>
        </div>,
      );
      expect(sprite?.getAttribute("data-sprite-mode")).toBe("working");
      expect(sprite?.getAttribute("data-sprite-row")).toBe("7");

      const stopPropTarget = screen.container.querySelector('[data-testid="stop-prop-target"]')!;
      await act(() => {
        stopPropTarget.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            clientX: rect.left + rect.width / 2 + 120,
            clientY: rect.top + rect.height / 2,
          }),
        );
      });
      expect(sprite?.getAttribute("data-sprite-mode")).toBe("look");
      expect(sprite?.getAttribute("data-sprite-row")).toBe("9");
      expect(sprite?.getAttribute("data-sprite-col")).toBe("4");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_200);
      });
      expect(sprite?.getAttribute("data-sprite-mode")).toBe("working");
      expect(sprite?.getAttribute("data-sprite-row")).toBe("7");

      // Switching working -> idle while looking drops the working lookCell instead of carrying it over.
      await act(() => {
        window.dispatchEvent(
          new PointerEvent("pointermove", {
            clientX: rect.left + rect.width / 2 - 120,
            clientY: rect.top + rect.height / 2,
          }),
        );
      });
      expect(sprite?.getAttribute("data-sprite-mode")).toBe("look");
      expect(sprite?.getAttribute("data-sprite-row")).toBe("10");

      await screen.rerender(
        <div className="p-24">
          <BotPetSprite
            sheetUrl={fakeSheetUrl}
            layout={{ cols: 8, rows: 11 }}
            visualState="idle"
            interactive
            className="size-14"
          />
        </div>,
      );
      expect(sprite?.getAttribute("data-sprite-mode")).toBe("idle");
      expect(sprite?.getAttribute("data-sprite-row")).toBe("0");

      // Switching idle -> working while looking drops the idle lookCell too.
      await act(() => {
        window.dispatchEvent(
          new PointerEvent("pointermove", {
            clientX: rect.left + rect.width / 2 + 120,
            clientY: rect.top + rect.height / 2,
          }),
        );
      });
      expect(sprite?.getAttribute("data-sprite-mode")).toBe("look");
      expect(sprite?.getAttribute("data-sprite-row")).toBe("9");

      await screen.rerender(
        <div className="p-24">
          <BotPetSprite
            sheetUrl={fakeSheetUrl}
            layout={{ cols: 8, rows: 11 }}
            visualState="working"
            interactive
            className="size-14"
          />
        </div>,
      );
      expect(sprite?.getAttribute("data-sprite-mode")).toBe("working");
      expect(sprite?.getAttribute("data-sprite-row")).toBe("7");

      // Blurring the window stops the frame loop and resets to the resting frame; focus resumes it.
      const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      try {
        await act(() => {
          window.dispatchEvent(new Event("blur"));
        });
        expect(sprite?.getAttribute("data-sprite-col")).toBe("0");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(600);
        });
        expect(sprite?.getAttribute("data-sprite-col")).toBe("0");

        hasFocusSpy.mockReturnValue(true);
        await act(() => {
          window.dispatchEvent(new Event("focus"));
        });
        const colOnFocus = sprite?.getAttribute("data-sprite-col");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(sprite?.getAttribute("data-sprite-col")).not.toBe(colOnFocus);
      } finally {
        hasFocusSpy.mockRestore();
      }
    }

    // Restore idle before hover gesture assertion.
    await screen.rerender(
      <div className="p-24">
        <BotPetSprite
          sheetUrl={fakeSheetUrl}
          layout={{ cols: 8, rows: 11 }}
          visualState="idle"
          interactive
          className="size-14"
        />
      </div>,
    );

    // Hovering triggers the waving gesture (row 3).
    sprite!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    await expect
      .poll(() => ({
        mode: sprite?.getAttribute("data-sprite-mode"),
        row: sprite?.getAttribute("data-sprite-row"),
      }))
      .toEqual({ mode: "waving", row: "3" });

    // Incrementing jumpNonce triggers the jumping gesture (row 4).
    await screen.rerender(
      <div className="p-24">
        <BotPetSprite
          sheetUrl={fakeSheetUrl}
          layout={{ cols: 8, rows: 11 }}
          visualState="idle"
          interactive
          jumpNonce={1}
          className="size-14"
        />
      </div>,
    );
    await expect
      .poll(() => ({
        mode: sprite?.getAttribute("data-sprite-mode"),
        row: sprite?.getAttribute("data-sprite-row"),
      }))
      .toEqual({ mode: "jumping", row: "4" });
  });
});
