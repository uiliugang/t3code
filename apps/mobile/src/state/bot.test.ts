import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

// state/bot only needs these two atoms lazily inside its computed atoms; stub them
// so this unit test never loads the connection runtime (and React Native) behind them.
vi.mock("./server", () => ({
  environmentServerConfigsAtom: { kind: "server-configs" },
}));
vi.mock("./workspace", () => ({
  workspaceConnections: { environmentsAtom: { kind: "environments" } },
}));

import { appAtomRegistry } from "./atom-registry";
import { preferredBotEnvironmentIdAtom, setPreferredBotEnvironmentId } from "./bot";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

// Control atom without keepAlive: proves the registry's 0ms idle sweep really runs
// under these fake timers, so the preferred atom's survival is not a false positive.
const collectedAtom = Atom.make<EnvironmentId | null>(null);

beforeEach(() => {
  vi.useFakeTimers();
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  vi.runAllTimers();
});

afterEach(() => {
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  vi.runAllTimers();
  vi.useRealTimers();
});

it("keeps the preferred environment across the idle sweep with no subscriber", () => {
  setPreferredBotEnvironmentId(envB);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);

  // The registry removes unused nodes from a 0ms macro task; keepAlive must opt out.
  vi.runAllTimers();

  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);
});

it("keeps the preferred environment after a subscriber mounts and then unmounts", () => {
  setPreferredBotEnvironmentId(envB);
  // Mounting the Bot screen subscribes to the shared registry atom.
  const unmount = appAtomRegistry.mount(preferredBotEnvironmentIdAtom);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);

  // Leaving the Bot page unsubscribes; the idle sweep must not reset the selection.
  unmount();
  vi.runAllTimers();

  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);
});

it("resets an atom without keepAlive, proving the idle sweep is active", () => {
  appAtomRegistry.set(collectedAtom, envA);
  expect(appAtomRegistry.get(collectedAtom)).toBe(envA);

  vi.runAllTimers();

  expect(appAtomRegistry.get(collectedAtom)).toBeNull();
});
