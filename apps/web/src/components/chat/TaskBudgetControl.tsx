import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type TaskBudgetChange,
  type TaskBudgetSnapshot,
  type ThreadId,
  type TaskBudgetMetric,
  type TaskBudgetLimits,
  taskBudgetMetrics,
} from "@t3tools/contracts";
import {
  type BudgetFields,
  budgetLabels,
  budgetLine,
  budgetStatus,
  extendBudgetPreview,
  parseBudgetFields,
} from "@t3tools/client-runtime/task-budget";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useServerConfigs, useProject } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { ComposerBanner } from "./ComposerBanner";

function fieldsFor(limits: TaskBudgetLimits) {
  return Object.fromEntries(
    taskBudgetMetrics.flatMap((key) =>
      limits[key] === undefined ? [] : [[key, String(limits[key] ?? "")]],
    ),
  );
}

export function BudgetForm({
  initial,
  budget,
  extend = false,
  pending,
  save,
  cancel,
}: {
  initial: TaskBudgetLimits;
  budget?: TaskBudgetSnapshot;
  extend?: boolean;
  pending: boolean;
  save: (limits: TaskBudgetLimits, restore: TaskBudgetMetric[]) => void;
  cancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [values, setValues] = useState<BudgetFields>(() => fieldsFor(initial));
  const [restore, setRestore] = useState<TaskBudgetMetric[]>([]);
  const { limits, invalid } = parseBudgetFields(values, extend);
  const preview = budget && extend ? extendBudgetPreview(budget, limits) : null;
  const current = { ...budget?.defaults, ...budget?.overrides };
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid.length && !pending) save(limits, restore);
      }}
    >
      <p className="text-xs text-muted-foreground">
        {extend
          ? gt`Enter amounts to add. Leave other fields blank.`
          : gt`Leave a limit blank for unlimited. Zero disables subagents or automatic retries.`}
      </p>
      {taskBudgetMetrics.map((key) => {
        if (extend && current[key] == null) return null;
        const inherited = budget && !extend && values[key] === undefined;
        const fallback = restore.includes(key)
          ? budget?.currentDefaults[key]
          : budget?.defaults[key];
        return (
          <div key={key} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
            <label className="space-y-1 text-xs">
              <span>{m(budgetLabels[key])}</span>
              <Input
                size="sm"
                inputMode={key === "usd" ? "decimal" : "numeric"}
                value={values[key] ?? ""}
                placeholder={
                  inherited
                    ? gt`Project default · ${{ limit: String(fallback ?? gt`Unlimited`) }}`
                    : extend
                      ? "+"
                      : gt`Unlimited`
                }
                aria-invalid={invalid.includes(key)}
                onChange={(event) => {
                  setValues({ ...values, [key]: event.target.value });
                  setRestore(restore.filter((metric) => metric !== key));
                }}
              />
              {invalid.includes(key) ? (
                <span role="alert" className="text-destructive">
                  {key === "usd"
                    ? gt`Enter positive USD with up to two decimals.`
                    : gt`Enter a valid whole number.`}
                </span>
              ) : null}
            </label>
            {budget && !extend ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  if (
                    inherited &&
                    !restore.includes(key) &&
                    budget.defaults[key] === budget.currentDefaults[key]
                  ) {
                    setValues({ ...values, [key]: "" });
                  } else {
                    const next = { ...values };
                    delete next[key];
                    setValues(next);
                    setRestore([...restore.filter((metric) => metric !== key), key]);
                  }
                }}
              >
                {inherited &&
                !restore.includes(key) &&
                budget.defaults[key] === budget.currentDefaults[key]
                  ? gt`Unlimited`
                  : gt`Use current default`}
              </Button>
            ) : null}
            {preview ? (
              <span className="text-xs tabular-nums">
                {current[key]} → {preview.caps[key]}
              </span>
            ) : null}
          </div>
        );
      })}
      {preview?.blocked.length ? (
        <p className="text-xs text-warning">{gt`Still limited · ${{ limits: preview.blocked.map((key) => m(budgetLabels[key])).join(", ") }}`}</p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={cancel}
          disabled={pending}
        >{gt`Cancel`}</Button>
        <Button
          type="submit"
          size="sm"
          disabled={pending || !!invalid.length || (extend && !Object.keys(limits).length)}
        >
          {extend ? gt`Add budget and continue` : budget ? gt`Save and continue` : gt`Save`}
        </Button>
      </div>
    </form>
  );
}

export function TaskBudgetControl({
  environmentId,
  threadId,
  notice = false,
}: {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
  notice?: boolean;
}) {
  const server = useServerConfigs().get(environmentId);
  const { data, error } = useEnvironmentQuery(
    server?.environment.capabilities.taskBudgets
      ? orchestrationEnvironment.taskBudgets({ environmentId, input: threadId ? { threadId } : {} })
      : null,
  );
  if (!data?.length) return null;
  return (
    <>
      {data.map((budget) => {
        const alerted =
          budget.status !== "open" || budget.exhausted.length > 0 || budget.warning.length > 0;
        if (notice && !alerted) return null;
        return (
          <TaskBudgetButton
            key={budget.threadId}
            budget={budget}
            environmentId={environmentId}
            notice={notice}
            enabled={server?.settings.taskBudgetsEnabled === true}
            offline={!!error}
          />
        );
      })}
    </>
  );
}

function TaskBudgetButton({
  environmentId,
  budget,
  notice,
  enabled,
  offline,
}: {
  environmentId: EnvironmentId;
  budget: TaskBudgetSnapshot;
  notice: boolean;
  enabled: boolean;
  offline: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"set" | "extend" | "end" | "release" | null>(null);
  const [revision, setRevision] = useState(budget.revision);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { environments } = useEnvironments();
  const environment = environments.find((item) => item.environmentId === environmentId);
  const project = useProject({ environmentId, projectId: budget.projectId });
  const canEdit = useAtomValue(
    orchestrationEnvironment.changeTaskBudget.permissionAtom(environmentId),
  );
  const change = useAtomCommand(orchestrationEnvironment.changeTaskBudget, {
    reportFailure: false,
  });
  const limits = { ...budget.defaults, ...budget.overrides };
  const status = budgetStatus(budget, m);
  const submit = async (action: TaskBudgetChange["action"]) => {
    if (busy || !canEdit) return;
    setBusy(true);
    const result = await change({
      environmentId,
      input: { threadId: budget.threadId, revision, action },
    });
    setBusy(false);
    setFailed(result._tag === "Failure");
    if (result._tag === "Success") setMode(null);
  };
  const button = (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => {
        setOpen(true);
        setMode(null);
        setFailed(false);
      }}
    >{gt`Task budget`}</Button>
  );
  const reasons = [...budget.exhausted, ...budget.warning];
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {notice ? (
        <ComposerBanner.Root variant="warning">
          <ComposerBanner.Row>
            <ComposerBanner.Content>
              <span className="font-medium">
                {budget.title} · {status}
              </span>
              {reasons.map((key) => (
                <span key={key} className="block">
                  {m(budgetLabels[key])} · {budgetLine(budget, key, m)}
                </span>
              ))}
            </ComposerBanner.Content>
            <ComposerBanner.Actions>{button}</ComposerBanner.Actions>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      ) : (
        button
      )}
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{status}</DialogTitle>
          <DialogDescription>
            {environment?.label ?? environmentId} / {project?.title ?? budget.projectId} /{" "}
            {budget.title}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            {offline ? <p role="alert">{gt`Disconnected. Usage may be out of date.`}</p> : null}
            {!enabled ? (
              <p>{gt`Task budgets are off. Existing limits remain until released.`}</p>
            ) : null}
            {budget.inFlight > 0 ? (
              <p>{gt`Requests in progress · ${{ count: budget.inFlight }}`}</p>
            ) : null}
            {budget.uncertain ? (
              <p role="alert">{gt`Review the failed or interrupted step before continuing. Nothing will be replayed automatically.`}</p>
            ) : null}
            <dl className="divide-y divide-border">
              {taskBudgetMetrics.map((key) => (
                <div className="flex items-center justify-between gap-2 py-2" key={key}>
                  <dt>
                    {m(budgetLabels[key])}
                    <span className="block text-xs text-muted-foreground">
                      {budget.overrides[key] !== undefined ? gt`This task` : gt`Project at start`}
                    </span>
                  </dt>
                  <dd className={reasons.includes(key) ? "text-warning" : "tabular-nums"}>
                    {budgetLine(budget, key, m)}
                  </dd>
                </div>
              ))}
            </dl>
            <details className="text-xs text-muted-foreground">
              <summary>{gt`Usage breakdown and coverage`}</summary>
              {budget.members.map((member) => (
                <p className="mt-1 break-all" key={member.threadId}>
                  {member.threadId === budget.threadId ? gt`This task` : member.threadId} ·{" "}
                  {gt`${{ count: member.tokens }} tokens`} ·{" "}
                  {gt`USD ${{ amount: member.usd.toLocaleString(undefined, { maximumFractionDigits: 9 }) }}`}
                </p>
              ))}
              {budget.prices.map((price) => (
                <p key={price.model}>
                  {price.model} ·{" "}
                  {gt`USD per million · input ${{ input: price.inputPerMillion }}, output ${{ output: price.outputPerMillion }}, cache read ${{ read: price.cacheReadPerMillion }}, cache write ${{ write: price.cacheWritePerMillion }}`}
                </p>
              ))}
              <p>{gt`Only reported usage is counted. Reports may arrive at completion. Unpriced or overlapping work can be missing. Estimates may differ from invoices.`}</p>
              <p>{gt`T3 limits new requests. Provider-internal agents and retries may be invisible or only counted afterwards.`}</p>
              {budget.remotePending ? <p>{gt`Remote work is awaiting verification.`}</p> : null}
            </details>
            {failed || (mode !== null && revision !== budget.revision) ? (
              <p
                role="alert"
                className="text-destructive"
              >{gt`Budget changed or could not be saved. Check the latest limits and try again.`}</p>
            ) : null}
            {canEdit && !offline && budget.status !== "ended" ? (
              mode === "set" || mode === "extend" ? (
                <BudgetForm
                  key={mode}
                  budget={budget}
                  initial={mode === "extend" ? {} : budget.overrides}
                  extend={mode === "extend"}
                  pending={busy}
                  save={(values, restore) =>
                    void submit(
                      mode === "extend"
                        ? { type: "extend", amounts: values }
                        : { type: "set", overrides: values, restore },
                    )
                  }
                  cancel={() => setMode(null)}
                />
              ) : mode ? (
                <div className="space-y-2">
                  <p>
                    {mode === "end"
                      ? gt`End this task permanently? Current requests can finish. Files and messages stay.`
                      : gt`Remove all limits and continue pending work?`}
                  </p>
                  <div className="flex justify-end gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setMode(null)}
                    >{gt`Cancel`}</Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void submit({ type: mode })}
                    >{gt`Confirm`}</Button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      "end",
                      ...(enabled ? ["set" as const, "extend" as const] : ["release" as const]),
                    ] as const
                  ).map((action) => {
                    if (
                      action === "extend" &&
                      !taskBudgetMetrics.some((key) => limits[key] != null)
                    )
                      return null;
                    return (
                      <Button
                        key={action}
                        size="sm"
                        variant={action === "extend" ? "default" : "outline"}
                        onClick={() => {
                          setMode(action);
                          setRevision(budget.revision);
                          setFailed(false);
                        }}
                      >
                        {action === "end"
                          ? gt`End task`
                          : action === "release"
                            ? gt`Release limits`
                            : action === "extend"
                              ? gt`Add budget and continue`
                              : gt`Edit limits`}
                      </Button>
                    );
                  })}
                </div>
              )
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
