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
  const submit = async (problem: string, model: ModelSelection) => {
    if (!problem.trim() || busy) return false;
    if (active) {
      setOpen(route);
      return act({ type: "report", source: "manual", evidence: problem });
    }
    if (!selected || !validateTarget()) return false;
    const ok = await act({
      type: "start",
      problem,
      model,
      target: selected.target.trim(),
      repository: selected.repository.trim(),
      file: selected.file.trim(),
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
          <p className="w-full text-muted-foreground">{gt`Send a symptom and relevant text. Redacted evidence and the selected source file go to this model. No edits or commands until approved.`}</p>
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
      {plan.edits.map((edit) => (
        <div key={edit.line}>
          <code>
            {file}:{edit.line}
          </code>
          <p>{edit.purpose}</p>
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
  const [file, setFile] = useState(s.file);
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
  const { phase, plan } = s;
  const active = enabled && phase !== "ended";
  const problem = s.cleanup === "manual" || s.cleanup === "unknown";
  const analyze = (intent: "review" | "probe" | "fix", browser = false) =>
    void act({
      type: "analyze",
      intent,
      file: file.trim(),
      command: browser ? steps.trim() : command.trim(),
      browser,
      instructions: note,
    });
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
        {cleanup[s.cleanup]} {s.notice}
      </p>
      {s.details ? (
        <pre className="whitespace-pre-wrap">
          {s.file}
          {"\n"}
          {s.details}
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
      {active && operate && !problem ? (
        <div className="space-y-3">
          {plan && (phase === "proposed" || phase === "approved") ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={!write}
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
              disabled={plan.browser ? !preview : !terminal}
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
                      disabled={!write || !steps.trim() || !file.trim()}
                      onClick={() => analyze("probe", true)}
                    >{gt`Propose browser logs`}</Button>
                  </div>
                </details>
              ) : null}
              <Input
                value={file}
                onChange={(e) => setFile(e.target.value)}
                placeholder={gt`Relative source path (optional)`}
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
                  disabled={!write || !terminal || !file.trim() || !command.trim()}
                  onClick={() => analyze("probe")}
                >{gt`Propose temporary logs`}</Button>
                {s.rounds.at(-1)?.assessment?.causes.some((c) => c.status === "confirmed") ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!write || !file.trim()}
                    onClick={() => analyze("fix")}
                  >{gt`Propose fix`}</Button>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">{gt`For temporary logs, enter a JS or TS file and a single Node.js command. You can also use the project browser or terminal and add your observations here.`}</p>
            </>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
