import {
  parseBranchIssueUrl,
  type EnvironmentId,
  type ProjectId,
  type WorkItemId,
} from "@t3tools/contracts";

/**
 * Resolves the environment a ledger deep link opens its detail surface in. An explicit detail
 * environment wins, then a cross-environment id carried from the requirements board, and only then
 * the environment the ledger is currently showing.
 */
export function resolveDetailEnvironmentId(
  search: {
    readonly detailEnvironmentId?: EnvironmentId | undefined;
    readonly environmentId?: EnvironmentId | undefined;
  },
  fallback: EnvironmentId,
): EnvironmentId {
  return search.detailEnvironmentId ?? search.environmentId ?? fallback;
}

export type BotLedgerSearchPatch = {
  readonly mode?: "board" | "issues" | undefined;
  readonly ledgerTab?: "ledger" | "issues" | undefined;
};

/**
 * `/bot` owns its sub-tabs through `ledgerTab`, so a `mode=issues` patch meant for the standalone
 * requirements board would leave a stale mode that bounces the ledger back to the issues list.
 * Convert it to the ledger tab and always strip `mode` from the resulting search.
 */
export function prepareBotLedgerSearchPatch<T extends BotLedgerSearchPatch>(
  patch: T,
): Omit<T, "mode"> & { readonly mode: undefined; readonly ledgerTab?: "ledger" | "issues" } {
  const { mode, ...rest } = patch;
  return {
    ...rest,
    ...(mode === "issues" ? { ledgerTab: "issues" as const } : {}),
    mode: undefined,
  } as Omit<T, "mode"> & { readonly mode: undefined; readonly ledgerTab?: "ledger" | "issues" };
}

export type BotLedgerIssueUrlTarget =
  | { readonly kind: "wait" }
  | {
      readonly kind: "work-item";
      readonly environmentId: EnvironmentId;
      readonly workItemId: WorkItemId;
      readonly title: string;
    }
  | {
      readonly kind: "issue";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly tracker: "github" | "meituan";
      readonly scope: string;
      readonly key: string;
      readonly url: string;
    }
  | null;

/**
 * Resolves an `issueUrl`-only ledger deep link. A matching loaded work item opens its detail
 * surface; otherwise a recognized tracker URL with a project context opens the issue surface. While
 * the ledger is still loading it asks the caller to wait so the drawer is not closed by mistake.
 */
export function resolveBotLedgerIssueUrlTarget(input: {
  readonly issueUrl: string | undefined;
  readonly isPending: boolean;
  readonly items: ReadonlyArray<{
    readonly id: WorkItemId;
    readonly title: string;
    readonly issue?: { readonly url: string } | undefined;
  }>;
  readonly issueProjectId: ProjectId | undefined;
  readonly environmentId: EnvironmentId;
  /**
   * Whether the loaded `items` belong to the resolved detail environment. A cross-environment deep
   * link must not match the ledger's current items or wait on its load.
   */
  readonly matchLoadedItems?: boolean;
}): BotLedgerIssueUrlTarget {
  const { issueUrl } = input;
  if (issueUrl === undefined) return null;
  const matchLoadedItems = input.matchLoadedItems !== false;
  if (matchLoadedItems && input.isPending) return { kind: "wait" };

  const matched = matchLoadedItems
    ? input.items.find((item) => item.issue?.url === issueUrl)
    : undefined;
  if (matched !== undefined)
    return {
      kind: "work-item",
      environmentId: input.environmentId,
      workItemId: matched.id,
      title: matched.title,
    };

  const reference = parseBranchIssueUrl(issueUrl);
  if (reference === null || input.issueProjectId === undefined) return null;
  return {
    kind: "issue",
    environmentId: input.environmentId,
    projectId: input.issueProjectId,
    tracker: reference.provider,
    scope: reference.repository,
    key: reference.id,
    url: reference.url,
  };
}
