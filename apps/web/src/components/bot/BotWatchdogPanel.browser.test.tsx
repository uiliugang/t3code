import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const ENV = EnvironmentId.make("env:local");
const TARGET = ThreadId.make("thread:stuck");

const state = vi.hoisted(() => ({
  actions: [] as unknown[],
  snapshot: null as unknown,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => true) as never,
}));
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: state.snapshot,
    isPending: false,
    error: null,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => new Map([[ENV, { settings: DEFAULT_SERVER_SETTINGS }]])) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async (call: unknown) => {
    state.actions.push(call);
    return { _tag: "Success" };
  }) as never,
}));

import { render } from "../../../test/render";
import { BotWatchdogPanel } from "./BotWatchdogPanel";

function setupTarget(overrides: Record<string, unknown>) {
  state.actions = [];
  state.snapshot = {
    enabled: true,
    tier1IntervalSeconds: 45,
    botTarget: null,
    targets: [
      {
        threadId: TARGET,
        title: "Stuck thread",
        targetKind: "supervised_thread",
        healthStatus: "awaiting_confirmation",
        circuitState: "open",
        faultKind: "silent_stall",
        recoveryCount: 3,
        maxRecoveryAttempts: 3,
        lastErrorFingerprint: null,
        lastErrorSummary: null,
        nextRetryAt: null,
        mutedUntil: null,
        lastCheckedAt: null,
        lastRecoveredAt: null,
        lanePath: null,
        confirmationReason: null,
        ...overrides,
      },
    ],
    logs: [],
    updatedAt: "2026-01-01T00:00:00Z",
    tier2Enabled: false,
  };
}

it("resets the circuit, mutes, and force-recovers a stuck target", async () => {
  setupTarget({});
  await using _screen = await render(<BotWatchdogPanel environmentId={ENV} />);

  await page.getByRole("button", { name: "Reset circuit" }).click();
  await page.getByRole("button", { name: "Mute" }).click();
  await page.getByRole("button", { name: "Confirm recovery" }).click();
  await page.getByRole("button", { name: /Force recovery/ }).click();

  expect(state.actions).toEqual([
    { environmentId: ENV, input: { threadId: TARGET, action: "reset_circuit" } },
    { environmentId: ENV, input: { threadId: TARGET, action: "mute", durationMinutes: 60 } },
    { environmentId: ENV, input: { threadId: TARGET, action: "recover_now", force: true } },
  ]);
});
