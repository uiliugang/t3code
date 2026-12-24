import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hasMeituanIntegrationForScope,
  meituanToolIdsForSection,
  mepSpaceSummary,
  shouldDiscoverMeituanProjectSources,
} from "./meituanSettings.ts";

describe("Meituan settings sections", () => {
  it("reports an empty MEP association only after discovery succeeds", () => {
    const t = (message: string) => message;
    expect(mepSpaceSummary([], false, "pending", t)).toContain("Loading");
    expect(mepSpaceSummary([], false, "failed", t)).toContain("Unknown");
    expect(mepSpaceSummary([], false, "ready", t)).toBe("No MEP space linked");
    expect(mepSpaceSummary(["42"], true, "failed", t)).toContain("42");
  });
  it("discovers project sources only for the integration overview", () => {
    expect(shouldDiscoverMeituanProjectSources()).toBe(true);
    expect(shouldDiscoverMeituanProjectSources("issues")).toBe(false);
    expect(shouldDiscoverMeituanProjectSources("code")).toBe(false);
    expect(shouldDiscoverMeituanProjectSources("daxiang")).toBe(false);
    expect(shouldDiscoverMeituanProjectSources("skills")).toBe(false);
  });

  it("does not leak tools into DaXiang or disabled service sections", () => {
    const enabled = { code: true, issues: true, skills: true };
    expect(meituanToolIdsForSection("daxiang", enabled)).toEqual([]);
    expect(meituanToolIdsForSection("code", { ...enabled, code: false })).toEqual([]);
    expect(meituanToolIdsForSection("issues", { ...enabled, issues: false })).toEqual([]);
    expect(meituanToolIdsForSection("skills", { ...enabled, skills: false })).toEqual([]);
    expect(meituanToolIdsForSection(undefined, enabled)).toEqual([
      "meituan",
      "ones2",
      "mcm",
      "mtskills",
    ]);
  });

  it("enables Meituan navigation only for selected connected environments", () => {
    const localId = EnvironmentId.make("local");
    const remoteId = EnvironmentId.make("remote");
    const offlineId = EnvironmentId.make("offline");
    const localDisabled = {
      environmentId: localId,
      connection: { phase: "connected" as const },
      serverConfig: { settings: { meituanIntegrationEnabled: false } },
    };
    const remoteEnabled = {
      environmentId: remoteId,
      connection: { phase: "connected" as const },
      serverConfig: { settings: { meituanIntegrationEnabled: true } },
    };
    const offlineEnabled = {
      environmentId: offlineId,
      connection: { phase: "offline" as const },
      serverConfig: { settings: { meituanIntegrationEnabled: true } },
    };
    const all = [localDisabled, remoteEnabled, offlineEnabled];

    expect(hasMeituanIntegrationForScope(all, [localId])).toBe(false);
    expect(hasMeituanIntegrationForScope(all, [offlineId])).toBe(false);
    expect(hasMeituanIntegrationForScope(all, [])).toBe(false);
    expect(hasMeituanIntegrationForScope(all, new Set([localId, offlineId]))).toBe(false);
    expect(hasMeituanIntegrationForScope(all, [remoteId])).toBe(true);
    expect(hasMeituanIntegrationForScope(all, new Set([remoteId]))).toBe(true);
    expect(hasMeituanIntegrationForScope([localDisabled, offlineEnabled], null)).toBe(false);
    expect(hasMeituanIntegrationForScope(all, undefined)).toBe(true);
    expect(
      hasMeituanIntegrationForScope(
        all,
        [localId],
        [{ environmentId: localId, settings: { meituanIntegrationEnabled: true } }],
      ),
    ).toBe(true);
    expect(
      hasMeituanIntegrationForScope(
        all,
        [remoteId],
        [{ environmentId: remoteId, settings: { meituanIntegrationEnabled: false } }],
      ),
    ).toBe(false);
    expect(
      hasMeituanIntegrationForScope(
        all,
        [offlineId],
        [{ environmentId: offlineId, settings: { meituanIntegrationEnabled: true } }],
      ),
    ).toBe(false);
  });
});
