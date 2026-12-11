import type { EnvironmentId, ProjectId, WorkItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  prepareBotLedgerSearchPatch,
  resolveBotLedgerIssueUrlTarget,
  resolveDetailEnvironmentId,
} from "./botLedgerRoute";

const environmentId = (value: string) => value as EnvironmentId;
const projectId = (value: string) => value as ProjectId;
const workItemId = (value: string) => value as WorkItemId;

describe("resolveDetailEnvironmentId", () => {
  it("prefers an explicit detail environment over a cross-environment id", () => {
    expect(
      resolveDetailEnvironmentId(
        {
          detailEnvironmentId: environmentId("env-detail"),
          environmentId: environmentId("env-cross"),
        },
        environmentId("env-current"),
      ),
    ).toBe("env-detail");
  });

  it("keeps a cross-environment id from the requirements deep link", () => {
    expect(
      resolveDetailEnvironmentId(
        { environmentId: environmentId("env-cross") },
        environmentId("env"),
      ),
    ).toBe("env-cross");
  });

  it("falls back to the environment the ledger is showing", () => {
    expect(resolveDetailEnvironmentId({}, environmentId("env"))).toBe("env");
  });
});

describe("prepareBotLedgerSearchPatch", () => {
  it("converts the requirements issues mode into the ledger tab and strips mode", () => {
    const patch = prepareBotLedgerSearchPatch({
      mode: "issues" as const,
      who: "authored",
      status: "open",
    });

    expect(patch).toEqual({
      ledgerTab: "issues",
      who: "authored",
      status: "open",
      mode: undefined,
    });
  });

  it("clears a residual mode when switching back to the delivery tab", () => {
    // The stale `mode` lives in the previous search; sending an explicit `mode: undefined` in the
    // patch is what removes it during the merge.
    const patch = prepareBotLedgerSearchPatch({ ledgerTab: undefined });

    expect(patch).toEqual({ ledgerTab: undefined, mode: undefined });
  });

  it("leaves board-mode patches without a ledger tab", () => {
    const patch = prepareBotLedgerSearchPatch({ mode: "board" as const, trackerQuery: "picker" });

    expect(patch).toEqual({ trackerQuery: "picker", mode: undefined });
  });
});

describe("resolveBotLedgerIssueUrlTarget", () => {
  const environment = environmentId("env-current");
  const items = [
    {
      id: workItemId("item-1"),
      title: "Fix parser",
      issue: { url: "https://github.com/acme/repo/issues/17" },
    },
  ];

  it("does nothing without an issue URL", () => {
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: undefined,
        isPending: false,
        items,
        issueProjectId: undefined,
        environmentId: environment,
      }),
    ).toBeNull();
  });

  it("waits for the ledger while the work items are still loading", () => {
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: "https://github.com/acme/repo/issues/17",
        isPending: true,
        items: [],
        issueProjectId: projectId("project"),
        environmentId: environment,
      }),
    ).toEqual({ kind: "wait" });
  });

  it("opens the loaded work item that owns the issue URL", () => {
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: "https://github.com/acme/repo/issues/17",
        isPending: false,
        items,
        issueProjectId: projectId("project"),
        environmentId: environment,
      }),
    ).toEqual({
      kind: "work-item",
      environmentId: "env-current",
      workItemId: "item-1",
      title: "Fix parser",
    });
  });

  it("falls back to the issue surface for a recognized tracker URL with a project", () => {
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: "https://github.com/acme/repo/issues/17/",
        isPending: false,
        items: [],
        issueProjectId: projectId("project"),
        environmentId: environment,
      }),
    ).toEqual({
      kind: "issue",
      environmentId: "env-current",
      projectId: "project",
      tracker: "github",
      scope: "acme/repo",
      key: "17",
      url: "https://github.com/acme/repo/issues/17",
    });
  });

  it("does not match the ledger's items for a cross-environment deep link", () => {
    // `items` belong to the ledger environment; a detail link for another environment must not
    // borrow a work item id from them.
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: "https://github.com/acme/repo/issues/17",
        isPending: false,
        items,
        issueProjectId: projectId("project"),
        environmentId: environmentId("env-other"),
        matchLoadedItems: false,
      }),
    ).toEqual({
      kind: "issue",
      environmentId: "env-other",
      projectId: "project",
      tracker: "github",
      scope: "acme/repo",
      key: "17",
      url: "https://github.com/acme/repo/issues/17",
    });
  });

  it("resolves to nothing when a cross-environment URL cannot be parsed", () => {
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: "https://example.com/not-an-issue",
        isPending: false,
        items,
        issueProjectId: projectId("project"),
        environmentId: environmentId("env-other"),
        matchLoadedItems: false,
      }),
    ).toBeNull();
  });

  it("stays silent for an unrecognized URL or a missing project", () => {
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: "https://example.com/not-an-issue",
        isPending: false,
        items: [],
        issueProjectId: projectId("project"),
        environmentId: environment,
      }),
    ).toBeNull();
    expect(
      resolveBotLedgerIssueUrlTarget({
        issueUrl: "https://github.com/acme/repo/issues/17",
        isPending: false,
        items: [],
        issueProjectId: undefined,
        environmentId: environment,
      }),
    ).toBeNull();
  });
});
