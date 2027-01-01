import type {
  DeliveryEvidence,
  DeliveryScope,
  IssueProvider,
  RequirementIssueStateCategory,
  WorkItem,
  WorkItemDelivery,
} from "@t3tools/contracts";
import { verificationBlocksCompletion } from "./decide.ts";

export function isReleaseSkipped(
  delivery: Pick<WorkItemDelivery, "scope" | "releaseSkippedRevision">,
): boolean {
  return delivery.releaseSkippedRevision === delivery.scope.revision;
}

export function decideDelivery(
  provider: IssueProvider,
  scope: DeliveryScope,
  evidence: DeliveryEvidence,
  externalStateCategory?: RequirementIssueStateCategory,
  options?: { readonly releaseSkipped?: boolean },
) {
  if (evidence.anomaly !== null)
    return { progress: "delivery_exception", nextAction: "none" } as const;
  if (scope.confirmedRevision !== scope.revision || scope.requiredPullRequests.length === 0)
    return { progress: "needs_confirmation", nextAction: "none" } as const;
  if (
    !scope.requiredPullRequests.every((url) =>
      evidence.pullRequests.some((pr) => pr.url === url && pr.merged),
    )
  )
    return { progress: "awaiting_merge", nextAction: "none" } as const;
  // GitHub and PR-only Meituan deliveries need no release once every required PR has merged.
  if (provider === "github")
    return { progress: "delivery_complete", nextAction: "complete_external" } as const;
  const covered = scope.changedServices.filter((service) =>
    evidence.releases.some(
      (release) =>
        release.completed &&
        release.appkey === service.appkey &&
        release.target === service.target &&
        release.revision === service.revision,
    ),
  ).length;
  if (covered === scope.changedServices.length)
    return { progress: "delivery_complete", nextAction: "complete_external" } as const;
  if (options?.releaseSkipped === true)
    return { progress: "delivery_complete", nextAction: "complete_external" } as const;
  if (externalStateCategory === "done")
    return { progress: "delivery_complete", nextAction: "none" } as const;
  if (covered > 0) return { progress: "partially_released", nextAction: "none" } as const;
  if (evidence.planIds.length > 0 || evidence.releases.length > 0)
    return { progress: "awaiting_release", nextAction: "none" } as const;
  return { progress: "awaiting_plan", nextAction: "none" } as const;
}

export function isDeliverySynced(
  delivery: Pick<
    WorkItemDelivery,
    "scope" | "syncedRevision" | "externalStateCategory" | "reopenRequest"
  >,
  progress: ReturnType<typeof decideDelivery>["progress"],
): boolean {
  return (
    delivery.syncedRevision === delivery.scope.revision ||
    (progress === "delivery_complete" &&
      delivery.externalStateCategory === "done" &&
      delivery.reopenRequest === undefined)
  );
}

function deliveryCompletion(delivery: WorkItemDelivery) {
  const decision = decideDelivery(
    delivery.issue.provider,
    delivery.scope,
    delivery.evidence,
    delivery.externalStateCategory,
    { releaseSkipped: isReleaseSkipped(delivery) },
  );
  const synced = isDeliverySynced(delivery, decision.progress);
  const completeAndSynced =
    decision.progress === "delivery_complete" &&
    synced &&
    (delivery.syncError ?? null) === null &&
    delivery.evidence.anomaly === null;
  return { decision, synced, completeAndSynced };
}

export function isDeliveryCompleteAndSynced(delivery: WorkItemDelivery): boolean {
  return deliveryCompletion(delivery).completeAndSynced;
}

export function canManageAcceptedRelease(item: WorkItem): boolean {
  const delivery = item.delivery;
  if (
    item.status !== "done" ||
    item.acceptedAt === null ||
    delivery?.issue.provider !== "meituan" ||
    delivery.syncedRevision === delivery.scope.revision
  )
    return false;
  const { decision } = deliveryCompletion(delivery);
  return (
    decision.progress === "awaiting_plan" ||
    decision.progress === "awaiting_release" ||
    decision.progress === "partially_released"
  );
}

export function deliveryNeedsAcceptance(
  item: Pick<WorkItem, "status" | "submission" | "verification" | "deliveryAcceptanceRequired">,
) {
  return item.deliveryAcceptanceRequired === true || verificationBlocksCompletion(item);
}

export function resolveDeliveryWorkItemStatus(
  item: Pick<
    WorkItem,
    | "status"
    | "archived"
    | "acceptedAt"
    | "submission"
    | "verification"
    | "deliveryAcceptanceRequired"
  >,
  delivery: WorkItemDelivery,
): WorkItem["status"] {
  if (item.archived || deliveryNeedsAcceptance(item)) return item.status;
  const { decision, synced, completeAndSynced } = deliveryCompletion(delivery);
  if (completeAndSynced) return "done";
  if (
    item.status === "done" &&
    item.acceptedAt === null &&
    (decision.progress !== "delivery_complete" || !synced)
  )
    return "in_progress";
  return item.status;
}
