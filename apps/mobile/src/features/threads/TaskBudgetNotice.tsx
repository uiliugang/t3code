import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type TaskBudgetChange,
  type ThreadId,
  type TaskBudgetSnapshot,
  taskBudgetMetrics,
} from "@t3tools/contracts";
import {
  budgetLabels,
  budgetLine,
  budgetStatus,
  extendBudgetPreview,
  parseBudgetFields,
} from "@t3tools/client-runtime/task-budget";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

export function TaskBudgetNotice({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
}) {
  const server = useServerConfigs().get(environmentId);
  const { data, error } = useEnvironmentQuery(
    server?.environment.capabilities.taskBudgets
      ? orchestrationEnvironment.taskBudgets({ environmentId, input: threadId ? { threadId } : {} })
      : null,
  );
  const notices = data?.filter(
    (budget) =>
      budget.status !== "open" ||
      budget.exhausted.length ||
      budget.warning.length ||
      (threadId &&
        taskBudgetMetrics.some((metric) => {
          const limit = { ...budget.defaults, ...budget.overrides }[metric];
          const used = metric === "minutes" ? budget.used.seconds / 60 : budget.used[metric];
          return limit != null && used > 0 && used >= limit;
        })),
  );
  if (!notices?.length) return null;
  return (
    <ScrollView nestedScrollEnabled className="max-h-48 shrink px-3">
      {notices.map((budget) => (
        <TaskBudgetActions
          key={budget.threadId}
          budget={budget}
          environmentId={environmentId}
          enabled={server?.settings.taskBudgetsEnabled === true}
          offline={!!error}
        />
      ))}
    </ScrollView>
  );
}

function TaskBudgetActions({
  environmentId,
  budget,
  enabled,
  offline,
}: {
  environmentId: EnvironmentId;
  budget: TaskBudgetSnapshot;
  enabled: boolean;
  offline: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const canEdit = useAtomValue(
    orchestrationEnvironment.changeTaskBudget.permissionAtom(environmentId),
  );
  const change = useAtomCommand(orchestrationEnvironment.changeTaskBudget, {
    reportFailure: false,
  });
  const title = budgetStatus(budget, m);
  const context = [environmentId, budget.projectId, budget.title].join(" / ");
  const submit = async (action: TaskBudgetChange["action"]) => {
    if (busy || !canEdit) return;
    setBusy(true);
    const result = await change({
      environmentId,
      input: { threadId: budget.threadId, revision: budget.revision, action },
    });
    setBusy(false);
    if (result._tag === "Failure")
      Dialog.alert(
        gt`Budget changed or could not be saved. Check the latest limits and try again.`,
      );
  };
  const metrics = expanded ? taskBudgetMetrics : [...budget.exhausted, ...budget.warning];
  return (
    <View className="gap-1 rounded-xl border border-border bg-subtle p-2">
      <Button
        label={budget.title + " · " + title}
        size="compact"
        tone="text"
        onPress={() => setExpanded(!expanded)}
      />
      {offline ? <AppText>{gt`Disconnected. Usage may be out of date.`}</AppText> : null}
      {expanded ? <AppText>{context}</AppText> : null}
      {budget.inFlight > 0 ? (
        <AppText>{gt`Requests in progress · ${{ count: budget.inFlight }}`}</AppText>
      ) : null}
      {budget.uncertain ? (
        <AppText>{gt`Review the failed or interrupted step before continuing. Nothing will be replayed automatically.`}</AppText>
      ) : null}
      {metrics.map((key) => {
        const label = m(budgetLabels[key]);
        const limit = { ...budget.defaults, ...budget.overrides }[key];
        const summary = label + " · " + budgetLine(budget, key, m);
        return (
          <View key={key} className="flex-row items-center gap-2">
            <AppText className="flex-1 text-xs">{summary}</AppText>
            {enabled && canEdit && !offline && limit != null && budget.status !== "ended" ? (
              <Button
                label={gt`Add budget`}
                size="inline"
                tone="secondary"
                disabled={busy}
                onPress={() => {
                  Dialog.prompt({
                    title: label,
                    message: context + "\n" + summary,
                    initialValue: "",
                    confirmText: gt`Review`,
                    onConfirm: (value) => {
                      const { invalid, limits } = parseBudgetFields({ [key]: value }, true);
                      if (invalid.length || !limits[key])
                        return Dialog.alert(gt`Enter a valid positive amount.`);
                      const { caps, blocked } = extendBudgetPreview(budget, limits);
                      const remaining = blocked.length
                        ? gt`Still limited · ${{ limits: blocked.map((metric) => m(budgetLabels[metric])).join(", ") }}`
                        : "";
                      Dialog.confirm({
                        title: gt`Add budget and continue`,
                        message: [
                          context,
                          summary,
                          label + " +" + value + " → " + caps[key],
                          remaining,
                        ].join("\n"),
                        confirmText: gt`Confirm`,
                        onConfirm: () => void submit({ type: "extend", amounts: limits }),
                      });
                    },
                  });
                }}
              />
            ) : null}
          </View>
        );
      })}
      {canEdit && !offline && budget.status !== "ended" ? (
        <View className="flex-row justify-end gap-3">
          {!enabled ? (
            <Button
              label={gt`Release limits`}
              size="compact"
              tone="secondary"
              disabled={busy}
              onPress={() =>
                Dialog.confirm({
                  title: gt`Remove all limits and continue pending work?`,
                  message: context,
                  confirmText: gt`Confirm`,
                  onConfirm: () => void submit({ type: "release" }),
                })
              }
            />
          ) : null}
          <Button
            label={gt`End task`}
            size="compact"
            tone="danger"
            disabled={busy}
            onPress={() =>
              Dialog.confirm({
                title: gt`End this task permanently? Current requests can finish. Files and messages stay.`,
                message: context,
                destructive: true,
                confirmText: gt`End task`,
                onConfirm: () => void submit({ type: "end" }),
              })
            }
          />
        </View>
      ) : null}
    </View>
  );
}
