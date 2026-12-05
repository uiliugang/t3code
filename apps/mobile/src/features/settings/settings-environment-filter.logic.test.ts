import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  settingsEditorTarget,
  toggleSettingsEnvironment,
} from "./settings-environment-filter.logic";

describe("settings selection across disconnected environments", () => {
  const a = EnvironmentId.make("a");
  const b = EnvironmentId.make("b");
  const c = EnvironmentId.make("c");
  const d = EnvironmentId.make("d");
  const all = [a, b, c, d].map((environmentId) => ({ environmentId }));
  const connected = all.filter((entry) => entry.environmentId !== b);

  it("does not redirect a settings editor to another machine when its selection is offline", () => {
    expect(settingsEditorTarget(undefined, connected, [])).toBeUndefined();
    expect(settingsEditorTarget(b, connected, [all[0]!])).toBeUndefined();
    expect(settingsEditorTarget(c, connected, [])?.environmentId).toBe(c);
    expect(settingsEditorTarget(undefined, connected, [all[2]!])?.environmentId).toBe(c);
  });

  it.each([
    {
      name: "keeps offline environments selected from All",
      selected: null,
      toggles: [c],
      expected: [a, b, d],
    },
  ])("$name", ({ selected, toggles, expected }) => {
    let next: ReadonlySet<EnvironmentId> | null = selected;
    for (const id of toggles) {
      next = toggleSettingsEnvironment(next, connected, id, all);
    }
    expect(next).toEqual(expected === null ? null : new Set(expected));
  });
});
