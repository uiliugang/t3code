import { useState } from "react";
import { useGT, useMessages } from "gt-react";
import { BugIcon } from "lucide-react";
import {
  AuthFilesystemReadScope,
  AuthTerminalReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthPreviewOperateScope,
  type ChatImageAttachment,
  type DebugPlan,
  type ModelSelection,
  type RuntimeDebugAction,
  type RuntimeDebugSession,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { requestConfirmDialog } from "~/confirmDialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Sheet, SheetPopup, SheetHeader, SheetTitle, SheetDescription } from "../ui/sheet";

type Request = RuntimeDebugAction["request"];

export function useRuntimeDebug(
  ref: ScopedThreadRef,
  enabled: boolean,
  available: boolean,
  route: string,
  draft: boolean,
) {
  const { environmentId, threadId } = ref;
  const files = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const read = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const operate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const write = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const preview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const terminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const allowed = available && read && files;
  const gt = useGT();
  const m = useMessages();
  const readLogs = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const query = useEnvironmentQuery(
    allowed && readLogs && !draft
      ? threadEnvironment.runtimeDebug({ environmentId, input: { threadId } })
      : null,
  );
  const state = allowed && readLogs && !query.error ? query.data : null;
  const run = useAtomCommand(threadEnvironment.debugAction, { reportFailure: false });
  const [selection, setSelection] = useState<{
    route: string;
    target: string;
    file: string;
    repository: string;
  } | null>(null);
  const [opened, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = enabled && !!state && state.phase !== "ended";
  const selected = enabled && allowed && selection?.route === route ? selection : null;
  if (selection && (!selected || active)) setSelection(null);
  const act = async (request: Request) => {
    setBusy(true);
    setError("");
    const result = await run({
      environmentId,
      input: { threadId, id: state?.id ?? "", revision: state?.revision ?? 0, request },
    });
    setBusy(false);
    if (result._tag === "Failure") query.refresh();
    if (result._tag === "Failure") {
      setError(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Debug request failed. Check access and refresh.`,
      );
      return false;
    }
    return true;
  };
  const validateTarget = () => {
    if (selected && !selected.target.trim()) {
      setError(gt`Specify the instance on the target environment first.`);
      return false;
    }
    return true;
  };
  const submit = async (
    problem: string,
    model: ModelSelection,
    attachments?: ReadonlyArray<ChatImageAttachment>,
  ) => {
    if (!problem.trim() || busy) return false;
    const images = attachments === undefined || attachments.length === 0 ? {} : { attachments };
    if (active) {
      setOpen(route);
      return act({ type: "report", source: "manual", evidence: problem, ...images });
    }
    if (!selected || !validateTarget()) return false;
    const ok = await act({
      type: "start",
      problem,
      model,
      target: selected.target.trim(),
      repository: selected.repository.trim(),
      file: selected.file.trim(),
      ...images,
    });
    if (ok) setOpen(route);
    return ok;
  };
  const end = async () => {
    if (
      await requestConfirmDialog(gt`End debugging, stop the current run and remove temporary logs?`)
    ) {
      if (await act({ type: "end" })) setOpen(null);
    }
  };
  const status = state
    ? {
        ready: gt`Waiting for evidence`,
        analyzing: gt`Analyzing`,
        proposed: gt`Review plan`,
        approved: gt`Awaiting file approval`,
        armed: gt`Awaiting command approval`,
        running: gt`Reproducing`,
        ended: gt`Ended`,
      }[state.phase]
    : "";
  const controls =
    allowed && readLogs && (enabled || state) ? (
      <div className="flex flex-wrap items-center gap-1 px-2 py-1 text-xs">
        {enabled && operate ? (
          <Button
            size="xs"
            variant={active || selected ? "selected-outline" : "ghost-muted"}
            aria-pressed={!!selected || active}
            onClick={() =>
              active
                ? void end()
                : setSelection(selected ? null : { route, target: "", file: "", repository: "" })
            }
          >
            <BugIcon />
            {gt`Debug`}
          </Button>
        ) : null}
        {selected ? (
          <div className="grid min-w-0 flex-1 gap-1 sm:grid-cols-3">
            <Input
              size="sm"
              placeholder={gt`Target instance (required)`}
              aria-label={gt`Target instance (required)`}
              value={selected.target}
              onChange={(e) => setSelection({ ...selected, target: e.target.value })}
            />
            <Input
              size="sm"
              placeholder={gt`Repository alias (multi-root)`}
              aria-label={gt`Repository alias (multi-root)`}
              value={selected.repository}
              onChange={(e) => setSelection({ ...selected, repository: e.target.value })}
            />
            <Input
              size="sm"
              placeholder={gt`Relative source path (optional)`}
              aria-label={gt`Relative source path (optional)`}
              value={selected.file}
              onChange={(e) => setSelection({ ...selected, file: e.target.value })}
            />
          </div>
        ) : null}
        {state ? (
          <>
            <Button size="xs" variant="ghost" onClick={() => setOpen(route)}>
              {enabled ? status : gt`Debug cleanup`}
            </Button>
            {active && operate && state.phase !== "ready" ? (
              <Button
                size="xs"
                variant="ghost-destructive"
                onClick={() => void act({ type: "stop" })}
              >{gt`Stop`}</Button>
            ) : null}
            <Sheet open={opened === route} onOpenChange={(open) => setOpen(open ? route : null)}>
              <SheetPopup>
                <SheetHeader>
                  <SheetTitle>{enabled ? gt`Runtime debugging` : gt`Debug cleanup`}</SheetTitle>
                  <SheetDescription data-privacy="project">
                    {environmentId} · {state.root} · {enabled ? state.target : null}
                  </SheetDescription>
                </SheetHeader>
                <div
                  className="min-h-0 flex-1 space-y-4 overflow-auto px-6 pb-6 text-sm wrap-anywhere"
                  data-privacy="message"
                >
                  {error ? <p role="alert">{error}</p> : null}
                  <DebugDetails
                    key={state.id}
                    state={state}
                    enabled={enabled}
                    status={status}
                    operate={operate && !busy}
                    write={write}
                    terminal={terminal}
                    preview={preview}
                    act={act}
                    end={end}
                  />
                </div>
              </SheetPopup>
            </Sheet>
          </>
        ) : null}
        {error && opened !== route ? <span role="alert">{error}</span> : null}
        {selected ? (
          <p className="w-full text-muted-foreground">{gt`Describe the problem. The model receives redacted evidence, selected source files and any attached images. Check images for sensitive information before sending. Edits and commands require approval.`}</p>
        ) : null}
      </div>
    ) : null;
  return {
    controls,
    validateTarget,
    submit,
    sendTarget: active ? `${state.id}:${state.revision}` : selected,
    canSend: !busy && (!active || state?.phase === "ready"),
    show: () => setOpen(route),
  };
}

function PlanView({ plan, file }: { plan: DebugPlan; file: string }) {
  const gt = useGT();
  return (
    <section className="space-y-2 rounded-lg border p-3">
      <h3 className="font-medium">
        {plan.kind === "probe" ? gt`Temporary logging` : gt`Permanent fix`}
      </h3>
      {plan.files?.length ? (
        <p>
          {gt`Files`}: <code>{plan.files.map((entry) => entry.path).join(", ")}</code>
        </p>
      ) : null}
      {plan.kind === "probe" && plan.fields?.length ? (
        <p>
          {gt`Observed fields`}: <code>{plan.fields.join(", ")}</code>
        </p>
      ) : null}
      {(plan.runs ?? 1) > 1 ? (
        <p>
          {gt`Remaining rounds`}: {plan.runs}
        </p>
      ) : null}
      {plan.edits.map((edit) => (
        <div key={`${edit.file ?? plan.file}:${edit.line}`}>
          <code>
            {edit.file ?? file}:{edit.line}
          </code>
          <p>{edit.purpose}</p>
          {edit.fields?.length ? (
            <p className="text-xs text-muted-foreground">
              {gt`Fields`}: {edit.fields.join(", ")}
            </p>
          ) : null}
          <pre className="my-1 whitespace-pre-wrap rounded-md bg-muted p-2 text-xs">
            {plan.kind === "fix" ? "- " + edit.before + "\n" : ""}
            {"+ " + edit.after}
            {plan.kind === "probe" ? "\n  " + edit.before : ""}
          </pre>
        </div>
      ))}
      {plan.kind === "probe" ? (
        <>
          {plan.browser ? (
            <p>{gt`One replay in the matching browser tab, up to 30 seconds. Only the displayed fields are held in page memory. Reload the page after the file change. The buffer expires automatically.`}</p>
          ) : (
            <p>{gt`One Node.js command, until it exits or the deadline. Stop cancels it early. Only integers, booleans and the action are logged to its stderr. No server restart.`}</p>
          )}
          <pre className="whitespace-pre-wrap">{plan.command}</pre>
          <p>{new Date(plan.deadline).toLocaleString()}</p>
          <p>{gt`Temporary lines are removed on stop. Raw output is discarded. Redacted excerpts remain in this session and go to the model on analysis. Reload any processes still using the edited code.`}</p>
        </>
      ) : null}
    </section>
  );
}

function ExpansionChanges({ base, next }: { base: DebugPlan; next: DebugPlan }) {
  const gt = useGT();
  const changes: Array<{ key: string; label: string; detail: string }> = [];
  const baseFields = new Set(base.fields ?? []);
  const addedFields = (next.fields ?? []).filter((field) => !baseFields.has(field));
  if (addedFields.length)
    changes.push({
      key: "fields",
      label: gt`New fields`,
      detail: addedFields.join(", "),
    });
  const baseFiles = new Set([
    ...(base.files ?? []).map((entry) => entry.path),
    ...base.edits.map((edit) => edit.file ?? base.file),
  ]);
  const addedFiles = [
    ...new Set([
      ...(next.files ?? []).map((entry) => entry.path),
      ...next.edits.map((edit) => edit.file ?? next.file),
    ]),
  ].filter((file) => !baseFiles.has(file));
  if (addedFiles.length)
    changes.push({ key: "files", label: gt`Added files`, detail: addedFiles.join(", ") });
  const baseEdits = new Map(
    base.edits.map((edit) => [`${edit.file ?? base.file}:${edit.line}`, edit]),
  );
  const changedLocations = [
    ...new Set(
      next.edits
        .filter((edit) => {
          const key = `${edit.file ?? next.file}:${edit.line}`;
          const previous = baseEdits.get(key);
          return (
            !previous ||
            previous.after !== edit.after ||
            previous.before !== edit.before ||
            previous.action !== edit.action ||
            (previous.fields ?? []).join(",") !== (edit.fields ?? []).join(",")
          );
        })
        .map((edit) => `${edit.file ?? next.file}:${edit.line}`),
    ),
  ];
  if (changedLocations.length)
    changes.push({
      key: "edits",
      label: gt`Added or changed locations`,
      detail: changedLocations.join(", "),
    });
  if (next.deadline !== base.deadline)
    changes.push({
      key: "deadline",
      label: gt`Deadline`,
      detail: new Date(next.deadline).toLocaleString(),
    });
  if ((next.runs ?? 1) !== (base.runs ?? 1))
    changes.push({
      key: "runs",
      label: gt`Rounds`,
      detail: String(next.runs ?? 1),
    });
  if (next.command !== base.command || next.browser !== base.browser)
    changes.push({
      key: "command",
      label: next.browser ? gt`Browser steps` : gt`Command`,
      detail: next.command,
    });
  return (
    <div className="space-y-1">
      <h4 className="font-medium">{gt`Changes`}</h4>
      {changes.length ? (
        <ul className="list-disc space-y-1 ps-5">
          {changes.map((change) => (
            <li key={change.key}>
              {change.label}: <code className="whitespace-pre-wrap">{change.detail}</code>
            </li>
          ))}
        </ul>
      ) : (
        <p>{gt`The updated plan keeps the same boundaries. Review the complete scope below.`}</p>
      )}
    </div>
  );
}

function DebugDetails({
  state: s,
  enabled,
  status,
  operate,
  write,
  terminal,
  preview,
  act,
  end,
}: {
  state: RuntimeDebugSession;
  enabled: boolean;
  status: string;
  operate: boolean;
  write: boolean;
  terminal: boolean;
  preview: boolean;
  act: (request: Request) => Promise<boolean>;
  end: () => Promise<void>;
}) {
  const gt = useGT();
  const initialFiles =
    s.plan?.files?.map((entry) => entry.path) ??
    (s.files?.length ? s.files : s.file ? [s.file] : []);
  const [sourceText, setSourceText] = useState(initialFiles.join("\n"));
  const [command, setCommand] = useState(
    (s.plan?.browser ? undefined : s.plan?.command) ??
      s.rounds.findLast((r) => r.source === "terminal")?.command ??
      "",
  );
  const [steps, setSteps] = useState(
    (s.plan?.browser ? s.plan.command : undefined) ??
      s.rounds.findLast((r) => r.source === "preview")?.command ??
      "",
  );
  const [note, setNote] = useState("");
  const [browserOutput, setBrowserOutput] = useState(s.plan?.browser ?? false);
  const [extendDeadline, setExtendDeadline] = useState(false);
  const [additionalRounds, setAdditionalRounds] = useState(0);
  const { phase, plan } = s;
  const active = enabled && phase !== "ended";
  const problem = s.cleanup === "manual" || s.cleanup === "unknown";
  const selectedFiles = sourceText
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const file = selectedFiles[0] ?? "";
  const analyze = (intent: "review" | "probe" | "fix", browser = false) =>
    void act({
      type: "analyze",
      intent,
      file,
      ...(selectedFiles.length > 1 ? { files: selectedFiles } : {}),
      command: browser ? steps.trim() : command.trim(),
      browser,
      instructions: note,
    });
  const expand = () => {
    if (!plan || !file) return;
    void act({
      type: "expand",
      intent: "probe",
      file,
      ...(selectedFiles.length > 1 ? { files: selectedFiles } : {}),
      command: browserOutput ? steps.trim() : command.trim(),
      browser: browserOutput,
      instructions: note,
      extendDeadline,
      additionalRounds,
    });
  };
  const launch = async (cmd: string, browser = false) => {
    if (browser) {
      if (
        await requestConfirmDialog(gt`Run these browser steps once?`, {
          details: (
            <pre className="whitespace-pre-wrap">
              {s.target}
              {"\n"}
              {cmd}
            </pre>
          ),
        })
      )
        await act({ type: "preview", command: cmd });
      return;
    }
    if (
      await requestConfirmDialog(gt`Run this command once in the displayed working directory?`, {
        details: <pre className="whitespace-pre-wrap">{cmd}</pre>,
      })
    )
      await act({ type: "run", command: cmd });
  };
  const report = async (source: "manual" | "browser") => {
    if (await act({ type: "report", source, evidence: note })) setNote("");
  };
  const labels = {
    confirmed: gt`Confirmed`,
    excluded: gt`Ruled out`,
    unknown: gt`Insufficient evidence`,
  };
  const verification = {
    passed: gt`Verification passed`,
    failed: gt`Verification failed`,
    mismatch: gt`Conditions changed`,
    unverified: gt`Unverified`,
    aborted: gt`Verification aborted`,
  };
  const notices: Record<string, string> = {
    "Scope change declined. Original plan unchanged.": gt`Scope change declined. Original plan unchanged.`,
    "Scope confirmed. Allow the file change to apply it.": gt`Scope confirmed. Allow the file change to apply it.`,
    "Scope expanded. Temporary logging remains active.": gt`Scope expanded. Temporary logging remains active.`,
    "No safe scope change proposed. Check the evidence, files and requested scope.": gt`No safe scope change proposed. Check the evidence, files and requested scope.`,
    "Plan declined.": gt`Plan declined.`,
    "Stopped.": gt`Stopped.`,
    "Stopped. Check cleanup before starting another run.": gt`Stopped. Check cleanup before starting another run.`,
    "Verification aborted.": gt`Verification aborted.`,
    "Plan expired. Verification aborted.": gt`Plan expired. Verification aborted.`,
    "Permanent change applied. Repeat the original steps.": gt`Permanent change applied. Repeat the original steps.`,
    "Finished one run. Analyze the observed result.": gt`Finished one run. Analyze the observed result.`,
    "Access ended.": gt`Access ended.`,
  };
  const cleanup = {
    none: gt`No temporary edits`,
    clean: gt`Cleaned up`,
    pending: gt`Temporary edits present`,
    manual: gt`Manual cleanup needed`,
    unknown: gt`Cleanup unverified`,
  };
  const source = {
    report: gt`Initial report`,
    manual: gt`User report`,
    preview: gt`Built-in browser`,
    browser: gt`Browser observation (user)`,
    terminal: gt`Terminal`,
  };
  return (
    <>
      {enabled ? (
        <p className="font-medium">
          {status} · {s.model.model}
        </p>
      ) : null}
      <p role="status">
        {cleanup[s.cleanup]} {Object.hasOwn(notices, s.notice) ? notices[s.notice] : s.notice}
      </p>
      {s.details ? (
        <pre className="whitespace-pre-wrap">
          {s.files?.length ? s.files.join("\n") : s.file}
          {s.details ? "\n" + s.details : ""}
        </pre>
      ) : null}
      {problem ? (
        <>
          <p>{gt`Remove only the marked temporary lines, preserve overlapping changes, then check again.`}</p>
          <Button
            disabled={!write || !operate}
            onClick={() => void act({ type: "cleanup" })}
          >{gt`Check cleanup again`}</Button>
        </>
      ) : null}
      {active && operate ? (
        <div className="flex gap-2">
          {phase !== "ready" ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void act({ type: "stop" })}
            >{gt`Stop`}</Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost-destructive"
            onClick={() => void end()}
          >{gt`End debugging`}</Button>
        </div>
      ) : null}
      {enabled ? (
        <>
          <p className="whitespace-pre-wrap">{s.problem}</p>
          {s.rounds.map((round, i) => {
            const a = round.assessment;
            return (
              <details
                key={round.id}
                open={i === s.rounds.length - 1}
                className="space-y-2 border-t pt-2"
              >
                <summary className="cursor-pointer font-medium">
                  {i + 1} · {source[round.source]} · {new Date(round.at).toLocaleString()}
                </summary>
                <pre className="whitespace-pre-wrap rounded-md bg-muted p-2 text-xs">
                  {[round.version, round.command, round.source !== "report" ? round.evidence : ""]
                    .filter(Boolean)
                    .join("\n")}
                </pre>
                {a ? (
                  <>
                    <p className="font-medium">
                      {a.result} · {verification[a.verification]}
                    </p>
                    {(["confirmed", "excluded", "unknown"] as const).map((k) => {
                      const list = a.causes.filter((c) => c.status === k);
                      return list.length ? (
                        <div key={k}>
                          <h4 className="font-medium">{labels[k]}</h4>
                          {list.map((c) => (
                            <div key={c.name} className="mb-2 border-s-2 ps-2">
                              <strong>{c.name}</strong>
                              <p>{c.evidence}</p>
                              <p className="text-muted-foreground">{c.next}</p>
                            </div>
                          ))}
                        </div>
                      ) : null;
                    })}
                    <p className="whitespace-pre-wrap">{a.steps}</p>
                  </>
                ) : null}
              </details>
            );
          })}
          {s.fix ? <PlanView plan={s.fix} file={s.fix.file} /> : null}
        </>
      ) : null}
      {plan && (enabled || problem) ? <PlanView plan={plan} file={s.file} /> : null}
      {plan && s.expansion && (enabled || problem) ? (
        <section className="space-y-2 rounded-lg border p-3">
          <h3 className="font-medium">{gt`Scope change awaiting confirmation`}</h3>
          <ExpansionChanges base={plan} next={s.expansion} />
          <h4 className="font-medium">{gt`Full updated scope`}</h4>
          <PlanView plan={s.expansion} file={s.expansion.file} />
          {active && operate && !problem ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={!write}
                onClick={() => void act({ type: "confirmExpansion", planId: s.expansion!.id })}
              >{gt`Confirm scope change`}</Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void act({ type: "rejectExpansion", planId: s.expansion!.id })}
              >{gt`Decline scope change`}</Button>
            </div>
          ) : null}
        </section>
      ) : null}
      {active && operate && !problem ? (
        <div className="space-y-3">
          {plan && (phase === "proposed" || phase === "approved") ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={!write || !!s.expansion}
                onClick={() =>
                  void act({ type: phase === "proposed" ? "confirm" : "write", planId: plan.id })
                }
              >
                {phase === "proposed" ? gt`Confirm scope` : gt`Allow file change`}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void act({ type: "reject" })}
              >{gt`Decline`}</Button>
            </div>
          ) : null}
          {phase === "armed" && plan ? (
            <Button
              disabled={(plan.browser ? !preview : !terminal) || !!s.expansion}
              onClick={() => void launch(plan.command, plan.browser)}
            >{gt`Approve command and run once`}</Button>
          ) : null}
          {phase === "ready" || phase === "proposed" ? (
            <>
              <Textarea
                value={note}
                rows={3}
                onChange={(e) => setNote(e.target.value)}
                placeholder={gt`Reproduction steps, result, sanitized evidence or plan adjustments`}
              />
              {phase === "ready" ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!note.trim()}
                    onClick={() => void report("manual")}
                  >{gt`Add manual result`}</Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!note.trim()}
                    onClick={() => void report("browser")}
                  >{gt`Add browser observation`}</Button>
                </div>
              ) : null}
              {preview ? (
                <details>
                  <summary className="cursor-pointer">{gt`Reproduce in the built-in browser`}</summary>
                  <p>{gt`Open the exact target URL in this thread. Enter one step per line using click, type, wait or read and a class or ID selector. Finish with read. Only the selected text is retained after redaction.`}</p>
                  <Textarea
                    rows={4}
                    value={steps}
                    onChange={(e) => setSteps(e.target.value)}
                    // oxlint-disable-next-line t3code/no-untranslated-copy, t3code/require-ui-translation -- Literal browser commands are parsed in English.
                    placeholder={"type #query A\ntype #query AB\nwait #done\nread #results"}
                  />
                  <div className="flex flex-wrap gap-2">
                    {phase === "ready" ? (
                      <Button
                        size="sm"
                        disabled={!steps.trim()}
                        onClick={() => void launch(steps.trim(), true)}
                      >{gt`Approve browser steps`}</Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!write || !steps.trim() || !file}
                      onClick={() => analyze("probe", true)}
                    >{gt`Propose browser logs`}</Button>
                  </div>
                </details>
              ) : null}
              <Textarea
                rows={2}
                value={sourceText}
                onChange={(e) => setSourceText(e.target.value)}
                placeholder={gt`Relative JS/TS source paths, one per line`}
              />
              <Input
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder={gt`One reproduction command`}
              />
              <div className="flex flex-wrap gap-2">
                {phase === "ready" ? (
                  <>
                    <Button
                      size="sm"
                      onClick={() => analyze("review")}
                    >{gt`Analyze evidence`}</Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!terminal || !command.trim()}
                      onClick={() => void launch(command.trim())}
                    >{gt`Run once`}</Button>
                  </>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!write || !terminal || !file || !command.trim()}
                  onClick={() => analyze("probe")}
                >{gt`Propose temporary logs`}</Button>
                {s.rounds.at(-1)?.assessment?.causes.some((c) => c.status === "confirmed") ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!write || !file}
                    onClick={() => analyze("fix")}
                  >{gt`Propose fix`}</Button>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">{gt`For temporary logs, enter one or more JS or TS files and a single Node.js command. You can also use the project browser or terminal and add your observations here.`}</p>
            </>
          ) : null}
          {plan?.kind === "probe" &&
          !s.expansion &&
          ["proposed", "approved", "armed"].includes(phase) ? (
            <details className="space-y-2 rounded-lg border p-3">
              <summary className="cursor-pointer font-medium">{gt`Adjust scope and confirm again`}</summary>
              <p className="text-xs text-muted-foreground">{gt`Adding files, fields or locations, changing output, extending the deadline or adding rounds requires a new confirmation. The current plan stays active until you confirm the change.`}</p>
              <Textarea
                rows={2}
                value={sourceText}
                onChange={(e) => setSourceText(e.target.value)}
                placeholder={gt`Relative JS/TS source paths, one per line`}
              />
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={browserOutput}
                  onChange={(e) => setBrowserOutput(e.target.checked)}
                />
                {gt`Use built-in browser output`}
              </label>
              {browserOutput ? (
                <Textarea
                  rows={3}
                  value={steps}
                  onChange={(e) => setSteps(e.target.value)}
                  placeholder={gt`Browser steps, ending with read`}
                />
              ) : (
                <Input
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder={gt`One reproduction command`}
                />
              )}
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={extendDeadline}
                    onChange={(e) => setExtendDeadline(e.target.checked)}
                  />
                  {gt`Extend collection to 10 minutes from confirmation`}
                </label>
                <label className="flex items-center gap-2">
                  {gt`Additional rounds`}
                  <Input
                    type="number"
                    min={0}
                    max={3}
                    className="w-20"
                    value={additionalRounds}
                    onChange={(e) =>
                      setAdditionalRounds(Math.max(0, Math.min(3, Number(e.target.value) || 0)))
                    }
                  />
                </label>
              </div>
              <Textarea
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={gt`Describe the scope change, for example add an elapsed field or another output location`}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={
                  !write ||
                  !file ||
                  !(browserOutput ? steps.trim() : command.trim()) ||
                  (!browserOutput && !terminal)
                }
                onClick={() => expand()}
              >{gt`Propose scope change`}</Button>
            </details>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
