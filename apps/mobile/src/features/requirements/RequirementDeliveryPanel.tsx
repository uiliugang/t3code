import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  CommandId,
  isMeituanServiceEnabled,
  type EnvironmentId,
  type WorkItem,
  type WorkItemCommandInput,
  type IssueOption,
  type DeliverySummary,
  type ThreadId,
  type WorkItemId,
} from "@t3tools/contracts";
import {
  canManageMeituanRelease,
  DELIVERY_PROGRESS_LABELS,
  formatServiceReleaseStatus,
  formatStalePlanLabel,
  parseMcmPlanIdInput,
  pullRequestLabel,
  workItemNeedsDeliveryAcceptance,
  workItemExecutionIsActive,
} from "@t3tools/client-runtime/work-item";
import { useState } from "react";
import { Linking, View } from "react-native";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import { uuidv4 } from "../../lib/uuid";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { IssuePicker } from "./IssuePicker";
import { DeliveryStages } from "./DeliveryStages";
import { Disclosure } from "./RequirementPrimitives";
import {
  completionDisclosureOpen,
  type CompletionDisclosureOverride,
} from "./completionDisclosure";
import { IconButton } from "../../components/ui/IconButton";

export function RequirementDeliveryPanel({
  environmentId,
  item,
  summary,
  transitions = [],
}: {
  environmentId: EnvironmentId;
  item: WorkItem;
  summary?: DeliverySummary | undefined;
  transitions?: readonly IssueOption[];
}) {
  const t = useUiTranslation();
  const navigation = useNavigation();
  const canRefresh = useAtomValue(
    serverEnvironment.refreshWorkItemDelivery.permissionAtom(environmentId),
  );
  const canCreateMcm = useAtomValue(
    serverEnvironment.createWorkItemMcmPlan.permissionAtom(environmentId),
  );
  const canSkipRelease = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "skip_release" }),
  );
  const canManagePlans = useAtomValue(
    serverEnvironment.mutateWorkItem.permissionAtom(environmentId, { type: "release_plans" }),
  );
  const mutate = useAtomCommand(serverEnvironment.mutateWorkItem);
  const refresh = useAtomCommand(serverEnvironment.refreshWorkItemDelivery);
  const createMcmPlan = useAtomCommand(serverEnvironment.createWorkItemMcmPlan);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [reopenDraft, setReopenDraft] = useState<{ itemId: WorkItemId; value: string } | null>(
    null,
  );
  const [completionDraft, setCompletionDraft] = useState<{
    itemId: WorkItemId;
    value: string;
  } | null>(null);
  const [bindDraft, setBindDraft] = useState<{
    itemId: WorkItemId;
    value: string;
    invalid: boolean;
  } | null>(null);
  const [completionOverride, setCompletionOverride] = useState<CompletionDisclosureOverride | null>(
    null,
  );
  const delivery = item.delivery;
  const config = useEnvironmentServerConfig(environmentId);
  const enabled =
    delivery?.issue.provider !== "meituan" ||
    isMeituanServiceEnabled(config?.settings, "requirements");
  const needsCompletionState =
    delivery !== undefined &&
    delivery.issue.provider === "meituan" &&
    Boolean(delivery.syncError && /completed state/iu.test(delivery.syncError));
  const fallbackIssueDetail = useEnvironmentQuery(
    delivery !== undefined &&
      transitions.length === 0 &&
      enabled &&
      delivery.issue.provider === "meituan" &&
      (needsCompletionState || Boolean(delivery.evidence.anomaly))
      ? sourceControlEnvironment.issueDetail({
          environmentId,
          input: {
            projectId: item.projectId,
            provider: delivery.issue.provider,
            scope: delivery.issue.repository,
            id: delivery.issue.id,
          },
        })
      : null,
  );
  if (!delivery) return null;
  const reopenState = reopenDraft?.itemId === item.id ? reopenDraft.value : "";
  const completionState = completionDraft?.itemId === item.id ? completionDraft.value : "";
  const bindState = bindDraft?.itemId === item.id ? bindDraft : null;
  const effectiveTransitions =
    transitions.length > 0 ? transitions : (fallbackIssueDetail.data?.transitions ?? []);
  const releaseSkipped = delivery.releaseSkippedRevision === delivery.scope.revision;
  const activeMcmExecution = item.executions.findLast(
    (execution) =>
      execution.deliveryRevision === delivery.scope.revision &&
      workItemExecutionIsActive(execution),
  );
  const activeMcmThreadId = activeMcmExecution?.threadId ?? summary?.activeMcmThreadId;
  const releaseActionDisabled =
    busyAction !== null || !enabled || workItemNeedsDeliveryAcceptance(item);
  const canManageRelease =
    enabled &&
    !item.archived &&
    (item.status !== "done" || item.acceptedAt !== null) &&
    !releaseSkipped &&
    delivery.evidence.anomaly === null &&
    canManageMeituanRelease(delivery.issue.provider, summary);
  const stalePlans = delivery.evidence.stalePlans ?? [];
  const hasBoundOrStalePlans = delivery.evidence.planIds.length > 0 || stalePlans.length > 0;
  const canManagePlansForItem =
    enabled &&
    !item.archived &&
    (item.status !== "done" || canManageRelease) &&
    canManagePlans &&
    canRefresh;
  const canManageActivePlans = canManagePlansForItem && !releaseSkipped;
  const canBindPlans =
    canManageRelease && canManagePlans && canRefresh && delivery.scope.changedServices.length > 0;
  const mergedPullRequests = delivery.scope.requiredPullRequests.filter((url) =>
    delivery.evidence.pullRequests.some((pr) => pr.url === url && pr.merged),
  ).length;
  const completionOpen = completionDisclosureOpen(completionOverride, needsCompletionState);
  const openThread = (threadId: ThreadId) =>
    navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }));
  const run = async (action: string, input: WorkItemCommandInput) => {
    setBusyAction(action);
    await mutate({ environmentId, input });
    setBusyAction(null);
  };
  const handleCreateMcm = async () => {
    if (!canCreateMcm || releaseActionDisabled) return;
    setBusyAction("create_mcm");
    const result = await createMcmPlan({ environmentId, input: { id: item.id } });
    setBusyAction(null);
    if (result._tag === "Success" && result.value.reused) {
      openThread(result.value.threadId);
    }
  };
  const handleSkipRelease = async () => {
    if (!canSkipRelease || !canRefresh || releaseActionDisabled) return;
    setBusyAction("skip_release");
    const result = await mutate({
      environmentId,
      input: {
        type: "skip_release",
        commandId: CommandId.make(uuidv4()),
        id: item.id,
        expectedVersion: item.version,
        scopeRevision: delivery.scope.revision,
      },
    });
    if (result._tag === "Success") {
      await refresh({ environmentId, input: { id: item.id } });
    }
    setBusyAction(null);
  };
  const handleConfirmScope = async () => {
    if (!canRefresh || busyAction !== null || item.archived) return;
    setBusyAction("confirm_scope");
    const result = await mutate({
      environmentId,
      input: {
        type: "confirm_scope",
        commandId: CommandId.make(uuidv4()),
        id: item.id,
        expectedVersion: item.version,
        scopeRevision: delivery.scope.revision,
      },
    });
    if (result._tag === "Success" && enabled) {
      await refresh({ environmentId, input: { id: item.id } });
    }
    setBusyAction(null);
  };
  const handleCompletionState = async () => {
    if (busyAction !== null || !completionState || item.archived) return;
    setBusyAction("completion_state");
    const result = await mutate({
      environmentId,
      input: {
        type: "completion_state",
        commandId: CommandId.make(uuidv4()),
        id: item.id,
        expectedVersion: item.version,
        state: completionState,
      },
    });
    if (result._tag === "Success") {
      setCompletionDraft(null);
      await refresh({ environmentId, input: { id: item.id } });
    }
    setBusyAction(null);
  };
  const handleUpdateReleasePlans = async (
    action: string,
    planIds: ReadonlyArray<string>,
    options: {
      readonly dismissStalePlanIds?: ReadonlyArray<string> | undefined;
      readonly refreshAfter?: boolean | undefined;
    } = {},
  ) => {
    if (busyAction !== null) return false;
    setBusyAction(action);
    const result = await mutate({
      environmentId,
      input: {
        type: "release_plans",
        commandId: CommandId.make(uuidv4()),
        id: item.id,
        expectedVersion: item.version,
        planIds: [...planIds],
        ...(options.dismissStalePlanIds === undefined
          ? {}
          : { dismissStalePlanIds: [...options.dismissStalePlanIds] }),
      },
    });
    if (result._tag === "Success" && options.refreshAfter === true) {
      await refresh({ environmentId, input: { id: item.id } });
    }
    setBusyAction(null);
    return result._tag === "Success";
  };
  const handleBindPlan = async () => {
    if (bindState === null || busyAction !== null) return;
    const parsedId = parseMcmPlanIdInput(bindState.value);
    if (parsedId === null) {
      setBindDraft({ ...bindState, invalid: true });
      return;
    }
    const planIds = [...new Set([...delivery.evidence.planIds, parsedId])];
    const succeeded = await handleUpdateReleasePlans("bind", planIds, { refreshAfter: true });
    if (succeeded) setBindDraft(null);
  };
  return (
    <View className="gap-3">
      <View className="flex-row items-center justify-between">
        <Text className="text-sm font-t3-medium">{t("Delivery progress")}</Text>
        <IconButton
          accessibilityLabel={t("Refresh delivery")}
          icon="arrow.clockwise"
          disabled={!canRefresh || busyAction !== null || !enabled}
          onPress={async () => {
            setBusyAction("refresh");
            await refresh({ environmentId, input: { id: item.id } });
            setBusyAction(null);
          }}
        />
      </View>
      <DeliveryStages provider={delivery.issue.provider} summary={summary} />
      <Text className="text-xs text-foreground-muted">
        {summary
          ? t(
              summary.synced && summary.progress === "delivery_complete"
                ? "Completed"
                : DELIVERY_PROGRESS_LABELS[summary.progress],
            )
          : t("Needs confirmation")}
      </Text>
      {delivery.syncError ? (
        <Text className="text-danger-foreground">{t(delivery.syncError)}</Text>
      ) : null}
      {delivery.evidence.anomaly ? (
        <Text className="text-danger-foreground">{t(delivery.evidence.anomaly)}</Text>
      ) : null}
      {enabled && !item.archived && delivery.evidence.anomaly && effectiveTransitions.length > 0 ? (
        <>
          <IssuePicker
            label={t("Reopen issue")}
            value={reopenState}
            options={effectiveTransitions}
            onChange={(value) => setReopenDraft({ itemId: item.id, value })}
          />
          <Button
            label={t("Confirm reopen")}
            loading={busyAction === "reopen_delivery"}
            disabled={!canRefresh || busyAction !== null || !reopenState || item.archived}
            onPress={async () => {
              setBusyAction("reopen_delivery");
              const result = await mutate({
                environmentId,
                input: {
                  type: "reopen_delivery",
                  commandId: CommandId.make(uuidv4()),
                  id: item.id,
                  expectedVersion: item.version,
                  state: reopenState,
                },
              });
              if (result._tag === "Success") {
                setReopenDraft(null);
                await refresh({ environmentId, input: { id: item.id } });
              }
              setBusyAction(null);
            }}
          />
        </>
      ) : null}
      {item.sources.length > 0 ? (
        <Disclosure title={t("Linked conversations")} count={item.sources.length}>
          {item.sources.map((source) => (
            <View key={source.threadId} className="flex-row items-center gap-2">
              <View className="min-w-0 flex-1">
                <ListRow
                  label={source.title}
                  onPress={() =>
                    navigation.dispatch(
                      StackActions.push("Thread", { environmentId, threadId: source.threadId }),
                    )
                  }
                />
              </View>
              <IconButton
                accessibilityLabel={t("Unlink")}
                icon="xmark"
                disabled={!canRefresh || busyAction !== null}
                onPress={() =>
                  void run(`unlink:${source.threadId}`, {
                    type: "unlink_issue_thread",
                    commandId: CommandId.make(uuidv4()),
                    id: item.id,
                    expectedVersion: item.version,
                    threadId: source.threadId,
                  })
                }
              />
            </View>
          ))}
        </Disclosure>
      ) : null}
      <View className="border-t border-border-subtle pt-4">
        <Text className="text-sm font-t3-medium">
          {t("Necessary pull requests")} {summary?.mergedPullRequests ?? 0}/
          {delivery.scope.requiredPullRequests.length}
        </Text>
      </View>
      {!delivery.scope.requiredPullRequests.length ? (
        <Text className="text-xs text-foreground-muted">{t("No pull requests linked yet.")}</Text>
      ) : null}
      {delivery.scope.requiredPullRequests.map((url) => (
        <ListRow
          key={url}
          label={pullRequestLabel(url)}
          description={t(
            delivery.evidence.pullRequests.some((pr) => pr.url === url && pr.merged)
              ? "Merged"
              : "Awaiting merge",
          )}
          onPress={() => void Linking.openURL(url)}
        />
      ))}
      {delivery.issue.provider === "meituan" ? (
        <>
          <View className="border-t border-border-subtle pt-4">
            <Text className="text-sm font-t3-medium">{t("MCM releases")}</Text>
          </View>
          {delivery.scope.changedServices.length === 0 ? (
            <Text className="text-xs text-foreground-muted">
              {t(
                delivery.scope.confirmedRevision === delivery.scope.revision
                  ? "No MCM changed services required (PR-only delivery)."
                  : "No MCM changed services (PR-only delivery). After confirmation, merging all required pull requests will complete this delivery without an MCM plan.",
              )}
            </Text>
          ) : null}
          {delivery.scope.changedServices.map((service) => {
            const {
              release,
              label: releaseLabel,
              provenance,
            } = formatServiceReleaseStatus({ service, delivery, releaseSkipped }, t);
            return (
              <View
                key={`${service.appkey}/${service.target}/${service.revision}`}
                className="flex-row items-start justify-between gap-2"
              >
                <View className="min-w-0 flex-1">
                  <Text className="text-xs text-foreground">{service.appkey}</Text>
                  <Text className="mt-1 text-2xs text-foreground-muted">
                    {service.target} · {service.revision}
                  </Text>
                </View>
                <View className="shrink-0 items-end gap-0.5">
                  <Text
                    className={
                      release !== undefined
                        ? "text-xs text-adaptive-emerald-700-300"
                        : "text-xs text-foreground-muted"
                    }
                  >
                    {releaseLabel}
                  </Text>
                  {provenance !== "" ? (
                    <Text className="font-mono text-2xs text-foreground-muted">{provenance}</Text>
                  ) : null}
                </View>
              </View>
            );
          })}
          {delivery.evidence.planIds.length > 0 ? (
            <View className="gap-1">
              {delivery.evidence.planIds.map((id) => (
                <View key={id} className="min-h-11 flex-row items-center justify-between gap-2">
                  <Text className="font-mono text-xs tabular-nums text-foreground">
                    {t("MCM #{id}", { id })}
                  </Text>
                  {canManageActivePlans ? (
                    <IconButton
                      accessibilityLabel={t("Unbind MCM #{id}", { id })}
                      icon={busyAction === `unbind:${id}` ? "arrow.clockwise" : "xmark"}
                      disabled={busyAction !== null}
                      onPress={() =>
                        void handleUpdateReleasePlans(
                          `unbind:${id}`,
                          delivery.evidence.planIds.filter((planId) => planId !== id),
                          { refreshAfter: true },
                        )
                      }
                    />
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}
          {stalePlans.length > 0 ? (
            <View className="gap-1">
              {stalePlans.map((stale) => (
                <View
                  key={stale.planId}
                  className="min-h-11 flex-row items-center justify-between gap-2"
                >
                  <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2">
                    <Text className="font-mono text-xs tabular-nums text-foreground-muted">
                      {t("MCM #{id}", { id: stale.planId })}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      {formatStalePlanLabel(stale, t)}
                    </Text>
                  </View>
                  {canManagePlansForItem ? (
                    <IconButton
                      accessibilityLabel={t("Remove stale MCM #{id}", { id: stale.planId })}
                      icon={busyAction === `dismiss:${stale.planId}` ? "arrow.clockwise" : "xmark"}
                      disabled={busyAction !== null}
                      onPress={() =>
                        void handleUpdateReleasePlans(
                          `dismiss:${stale.planId}`,
                          delivery.evidence.planIds,
                          { dismissStalePlanIds: [stale.planId] },
                        )
                      }
                    />
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}
          {canManageRelease ? (
            <View className="gap-2 pt-1">
              <View className="flex-row flex-wrap gap-2">
                {activeMcmThreadId !== undefined ? (
                  <Button
                    label={t("Open MCM session")}
                    disabled={busyAction !== null}
                    onPress={() => openThread(activeMcmThreadId)}
                  />
                ) : (
                  <Button
                    label={t("Create MCM")}
                    tone="primary"
                    loading={busyAction === "create_mcm"}
                    disabled={!canCreateMcm || releaseActionDisabled}
                    onPress={() => void handleCreateMcm()}
                  />
                )}
                <Button
                  label={t("Skip release & finish")}
                  loading={busyAction === "skip_release"}
                  disabled={!canSkipRelease || !canRefresh || releaseActionDisabled}
                  onPress={() => void handleSkipRelease()}
                />
                {canBindPlans ? (
                  <Button
                    label={t(hasBoundOrStalePlans ? "Rebind MCM ID" : "Bind MCM ID")}
                    disabled={busyAction !== null}
                    onPress={() =>
                      setBindDraft((current) =>
                        current?.itemId === item.id
                          ? null
                          : { itemId: item.id, value: "", invalid: false },
                      )
                    }
                  />
                ) : null}
              </View>
              {canBindPlans && bindState !== null ? (
                <View className="gap-2">
                  <View className="flex-row items-center gap-2">
                    <View className="min-w-0 flex-1">
                      <AppTextInput
                        accessibilityLabel={t("MCM plan ID")}
                        placeholder={t("MCM plan ID or URL")}
                        value={bindState.value}
                        autoCapitalize="none"
                        autoCorrect={false}
                        returnKeyType="done"
                        className="min-h-11"
                        onChangeText={(value) =>
                          setBindDraft({ itemId: item.id, value, invalid: false })
                        }
                        onSubmitEditing={() => void handleBindPlan()}
                      />
                    </View>
                    <Button
                      label={t("Bind")}
                      tone="primary"
                      size="compact"
                      loading={busyAction === "bind"}
                      disabled={busyAction !== null}
                      onPress={() => void handleBindPlan()}
                    />
                    <Button
                      label={t("Cancel")}
                      tone="text"
                      size="compact"
                      disabled={busyAction !== null}
                      onPress={() => setBindDraft(null)}
                    />
                  </View>
                  {bindState.invalid ? (
                    <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                      {t("Enter a valid numeric MCM plan ID or URL.")}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </>
      ) : null}
      {!item.archived &&
      delivery.scope.confirmedRevision !== delivery.scope.revision &&
      delivery.scope.requiredPullRequests.length > 0 ? (
        <View className="gap-2 border-t border-border-subtle pt-4">
          <Text className="text-xs text-foreground-muted">
            {t("Required pull requests: {merged}/{total} merged", {
              merged: mergedPullRequests,
              total: delivery.scope.requiredPullRequests.length,
            })}
          </Text>
          {delivery.issue.provider === "meituan" ? (
            <Text className="text-xs text-foreground-muted">
              {delivery.scope.changedServices.length === 0
                ? t("No MCM changed services (PR-only delivery).")
                : delivery.scope.changedServices.length === 1
                  ? t("{count} changed service", { count: delivery.scope.changedServices.length })
                  : t("{count} changed services", {
                      count: delivery.scope.changedServices.length,
                    })}
            </Text>
          ) : null}
          <Button
            label={t("Confirm delivery scope")}
            loading={busyAction === "confirm_scope"}
            disabled={!canRefresh || busyAction !== null || item.archived}
            onPress={() => void handleConfirmScope()}
          />
        </View>
      ) : null}
      {enabled &&
      !item.archived &&
      delivery.issue.provider === "meituan" &&
      effectiveTransitions.length > 0 ? (
        <Disclosure
          title={t("Completed workflow state")}
          open={completionOpen}
          onToggle={() =>
            setCompletionOverride({
              forRequired: needsCompletionState,
              open: !completionOpen,
            })
          }
        >
          <IssuePicker
            label={t("Completed workflow state")}
            value={completionState}
            options={effectiveTransitions.filter((transition) => transition.category === "DONE")}
            onChange={(value) => setCompletionDraft({ itemId: item.id, value })}
          />
          <Button
            label={t("Save")}
            loading={busyAction === "completion_state"}
            disabled={!canRefresh || busyAction !== null || !completionState || item.archived}
            onPress={() => void handleCompletionState()}
          />
        </Disclosure>
      ) : null}
    </View>
  );
}
