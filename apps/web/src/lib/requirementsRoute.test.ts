import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId, ProjectId, ServerSettings, WorkItemId } from "@t3tools/contracts";

import {
  requirementsSearchToBotLedgerSearch,
  resolveRequirementsDestination,
} from "./requirementsRoute";

function config(botEnabled: boolean): { readonly settings: ServerSettings } {
  return { settings: { botEnabled } as ServerSettings };
}

const asEnvironmentId = (value: string) => value as EnvironmentId;

describe("requirementsSearchToBotLedgerSearch", () => {
  it("keeps every requirements deep-link field and opens the issues sub-tab for mode=issues", () => {
    const search = {
      mode: "issues" as const,
      environmentId: asEnvironmentId("env-a"),
      workItemId: "item-1" as WorkItemId,
      issueId: "17",
      issueProjectId: "project" as ProjectId,
      issueScope: "acme/repo",
      issueUrl: "https://github.com/acme/repo/issues/17",
      pullRequest: {
        projectId: "project" as ProjectId,
        repository: "acme/repo",
        number: 9,
      },
    };

    const result = requirementsSearchToBotLedgerSearch(search, asEnvironmentId("env-b"));

    expect(result).toMatchObject({
      env: "env-b",
      view: "ledger",
      ledgerTab: "issues",
      environmentId: "env-a",
      workItemId: "item-1",
      issueId: "17",
      issueProjectId: "project",
      issueScope: "acme/repo",
      issueUrl: "https://github.com/acme/repo/issues/17",
      pullRequest: search.pullRequest,
    });
    // `mode` is a requirements-board concept; the Bot ledger sub-tab owns it and the raw field must
    // not survive to bounce the ledger back to the issues list.
    expect(result.mode).toBeUndefined();
  });

  it("keeps a cross-environment detail target while routing to the Bot environment", () => {
    const result = requirementsSearchToBotLedgerSearch(
      {
        environmentId: asEnvironmentId("env-cross"),
        detailEnvironmentId: asEnvironmentId("env-detail"),
        workItemId: "item-1" as WorkItemId,
      },
      asEnvironmentId("env-current"),
    );

    expect(result).toMatchObject({
      env: "env-current",
      view: "ledger",
      environmentId: "env-cross",
      detailEnvironmentId: "env-detail",
      workItemId: "item-1",
    });
  });

  it("leaves the ledger tab implied for board-mode links", () => {
    const result = requirementsSearchToBotLedgerSearch(
      { mode: "board", view: "list", trackerQuery: "picker" },
      asEnvironmentId("env"),
    );
    expect(result).toMatchObject({ env: "env", view: "ledger", trackerQuery: "picker" });
    expect(result.ledgerTab).toBeUndefined();
  });
});

describe("resolveRequirementsDestination", () => {
  it("routes to the Bot ledger when the environment has Bot enabled", () => {
    const result = resolveRequirementsDestination({
      connectedEnvironmentIds: [asEnvironmentId("env")],
      serverConfigs: new Map([[asEnvironmentId("env"), config(true)]]),
      preferredEnvironmentId: asEnvironmentId("env"),
      search: { mode: "issues", issueId: "5", issueProjectId: "project" as ProjectId },
    });

    expect(result.to).toBe("/bot");
    expect(result.search).toMatchObject({
      env: "env",
      view: "ledger",
      ledgerTab: "issues",
      issueId: "5",
    });
  });

  it("keeps the standalone requirements board when Bot is off", () => {
    const search = { mode: "issues" as const, issueId: "5" };
    const result = resolveRequirementsDestination({
      connectedEnvironmentIds: [asEnvironmentId("env")],
      serverConfigs: new Map([[asEnvironmentId("env"), config(false)]]),
      preferredEnvironmentId: asEnvironmentId("env"),
      search,
    });

    expect(result).toEqual({ to: "/requirements", search });
  });

  it("falls back to any connected Bot environment when the preferred one has it off", () => {
    const result = resolveRequirementsDestination({
      connectedEnvironmentIds: [asEnvironmentId("plain"), asEnvironmentId("bot")],
      serverConfigs: new Map([
        [asEnvironmentId("plain"), config(false)],
        [asEnvironmentId("bot"), config(true)],
      ]),
      preferredEnvironmentId: asEnvironmentId("plain"),
      search: {},
    });

    expect(result.to).toBe("/bot");
    expect(result.search).toMatchObject({ env: "bot", view: "ledger" });
  });

  it("prefers visible Bot-enabled environments over an excluded primary environment", () => {
    const result = resolveRequirementsDestination({
      connectedEnvironmentIds: [
        asEnvironmentId("local"),
        asEnvironmentId("mid"),
        asEnvironmentId("remote"),
      ],
      serverConfigs: new Map([
        [asEnvironmentId("local"), config(true)],
        [asEnvironmentId("mid"), config(false)],
        [asEnvironmentId("remote"), config(true)],
      ]),
      preferredEnvironmentId: asEnvironmentId("mid"),
      visibleEnvironmentIds: [asEnvironmentId("mid"), asEnvironmentId("remote")],
      search: {},
    });

    expect(result.to).toBe("/bot");
    expect(result.search).toMatchObject({ env: "remote", view: "ledger" });
  });
});
