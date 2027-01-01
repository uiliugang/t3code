import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type {
  BrowserTestCommand,
  BrowserTestDraft,
  BrowserTestResult,
  BrowserTestRule,
  BrowserTestRun,
  BrowserTestStep,
  BrowserTestVersion,
  ScopedThreadRef,
  ProjectId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import {
  appendBrowserTestReport,
  browserTestOrigin,
  browserTestProblems,
  browserTestReport,
  browserTestRunIdFromSearch,
  browserTestRunLink,
  exportBrowserTest,
  recordedAddress,
} from "@t3tools/shared/browserTest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Cause from "effect/Cause";
import { T, useGT } from "gt-react";
import {
  ArrowDown,
  ArrowUp,
  ListChecks,
  MousePointer2,
  Square,
  TestTube2,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useComposerDraftStore } from "~/composerDraftStore";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { requestConfirmDialog } from "~/confirmDialog";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogDescription,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectTrigger, SelectValue, SelectItem, SelectPopup } from "../ui/select";
import { Switch } from "../ui/switch";

type Props = {
  threadRef: ScopedThreadRef;
  tabId: string | null;
  url: string;
  deepLinkRunId?: string | undefined;
  readOnly?: boolean | undefined;
  onDismiss?: (() => void) | undefined;
};
type Recording = NonNullable<BrowserTestResult["recording"]>;
type Session = { tabId: string; recordingId: string };
// Numbered editor rows are controlled by their current position.
const positionKey = (index: number) => String(index + 1);
const versionLabel = (version: number) => "v" + version;
const elapsedLabel = (run: BrowserTestRun) =>
  run.ended ? String(run.ended - run.started) + " ms" : "...";
const kinds = [
  "click",
  "fill",
  "select",
  "navigate",
  "reload",
  "visible",
  "text",
  "value",
] as const;
const checks = ["visible", "text", "value"] as const;
const emptyStep: BrowserTestStep = { kind: "click", target: "", value: "" };
const empty: BrowserTestDraft = { name: "", start: "", steps: [], parameters: [], timeout: 10 };

function Choice<K extends string>({
  items,
  value,
  change,
  labels,
}: {
  items: readonly K[];
  value: K;
  change: (value: K) => void;
  labels: Record<K, string>;
}) {
  return (
    <Select
      value={value}
      onValueChange={(v) => {
        if (v) change(v);
      }}
    >
      <SelectTrigger size="sm">
        <SelectValue>{labels[value]}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {items.map((v) => (
          <SelectItem key={v} value={v}>
            {labels[v]}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function BrowserTests(props: Props) {
  const { threadRef } = props;
  const enabled = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId))?.settings
    .browserTestsEnabled;
  const workspace = useAtomValue(environmentThreadShells.threadWorkspaceAtom(threadRef));
  const permitted = useAtomValue(previewEnvironment.tests.permissionAtom(threadRef.environmentId));
  const projectId = workspace?.projectId;
  const project = useProject(
    projectId ? scopeProjectRef(threadRef.environmentId, projectId) : null,
  );
  const run = useAtomCommand(previewEnvironment.tests, { reportFailure: false });
  return enabled && projectId && permitted ? (
    <ProjectTests
      key={JSON.stringify([threadRef.environmentId, projectId, threadRef.threadId])}
      {...props}
      send={(action) =>
        run({ environmentId: threadRef.environmentId, input: { projectId, action } })
      }
      title={project?.title ?? projectId}
    />
  ) : null;
}

function download(test: BrowserTestVersion) {
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(
    new Blob([exportBrowserTest(test)], { type: "text/javascript" }),
  );
  anchor.download = "browser.spec.js";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
}

function Parameters({
  test,
  values,
  setValues,
}: {
  test: BrowserTestVersion;
  values: Record<string, string>;
  setValues: (values: Record<string, string>) => void;
}) {
  return test.parameters.map((p) => (
    <label key={p.name} className="block text-xs">
      {p.name} · {p.kind}
      <Input
        type={p.kind === "secret" ? "password" : "text"}
        autoComplete="off"
        value={Object.hasOwn(values, p.name) ? values[p.name] : p.value}
        onChange={(e) => setValues({ ...values, [p.name]: e.target.value })}
      />
    </label>
  ));
}

export function ProjectTests({
  threadRef,
  send,
  title,
  tabId,
  url,
  deepLinkRunId,
  readOnly = false,
  onDismiss,
}: Props & {
  send: (
    action: BrowserTestCommand["action"],
  ) => Promise<AtomCommandResult<BrowserTestResult, unknown>>;
  title: string;
}) {
  const gt = useGT();
  const labels = {
    click: gt`Click`,
    fill: gt`Fill`,
    select: gt`Select`,
    navigate: gt`Navigate`,
    reload: gt`Reload`,
    visible: gt`Visible`,
    text: gt`Text matches`,
    value: gt`Value matches`,
  };
  const { environmentId } = threadRef;
  const [open, setOpen] = useState(Boolean(deepLinkRunId));
  const [deepLinkPending, setDeepLinkPending] = useState(Boolean(deepLinkRunId));
  const [targetThreadId, setTargetThreadId] = useState<ThreadId>(threadRef.threadId);
  const currentThread = useQuietThreadShell(threadRef);
  const targetThreads = useAtomValue(environmentThreadShells.visibleThreadShellsAtom)
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        thread.archivedAt === null &&
        thread.deletedAt === null,
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const targetOptions =
    (currentThread && (currentThread.archivedAt !== null || currentThread.deletedAt !== null)) ||
    targetThreads.some((thread) => thread.id === threadRef.threadId)
      ? targetThreads.map((thread) => ({ id: thread.id, title: thread.title }))
      : [
          { id: threadRef.threadId, title: currentThread?.title ?? "" },
          ...targetThreads.map((thread) => ({ id: thread.id, title: thread.title })),
        ];
  const targetOption = targetOptions.find((option) => option.id === targetThreadId);
  const targetLabel = (option: { id: ThreadId; title: string } | undefined) =>
    option
      ? option.title ||
        (option.id === threadRef.threadId ? gt`Current thread` : gt`Untitled thread`)
      : "";
  const [data, setData] = useState<BrowserTestResult>({});
  const [error, setError] = useState("");
  const [session, setSession] = useState<Session | null>(null);
  const [snapshot, snapshotSet] = useState<Recording | null>(null);
  const [sensitive, setSensitive] = useState(false);
  const [picking, setPicking] = useState<number | null>(null);
  const [check, setCheck] = useState<BrowserTestStep | null>(null);
  const [extra, setExtra] = useState<{ at: number; step: BrowserTestStep }[]>([]);
  const [draft, setDraft] = useState<BrowserTestDraft | null>(null);
  const [selected, select] = useState<BrowserTestVersion | null>(null);
  const [origin, setOrigin] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [retry, setRetry] = useState<{
    run: BrowserTestRun;
    values: Record<string, string>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const command = useStableCallback(async (action: BrowserTestCommand["action"]) => {
    const result = await send(action);
    if (result._tag === "Failure") {
      const failure = Cause.squash(result.cause);
      setError(
        failure instanceof Error
          ? failure.message
          : gt`Reconnect and review the last recorded step.`,
      );
      return null;
    }
    return result.value;
  });
  const refresh = useStableCallback(async (requestedId?: string, requestedRunId?: string) => {
    const id = requestedId ?? selected?.id;
    const runId = requestedRunId ?? deepLinkRunId;
    const result = await command({
      kind: "list",
      ...(id ? { id } : {}),
      ...(runId ? { runId } : {}),
    });
    if (!result) {
      setData({});
      setDeepLinkPending(false);
      return;
    }
    if (runId && !result.runs?.some((run) => run.runId === runId)) {
      setError(gt`This result is unavailable or you no longer have access.`);
      setData({ ...result, runs: [] });
      setDeepLinkPending(false);
      return;
    }
    setData(result);
    setDeepLinkPending(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a result deep link reads that run from the environment once per URL
  useEffect(() => {
    if (!open || !deepLinkRunId) return;
    void refresh(undefined, deepLinkRunId);
  }, [deepLinkRunId, open, refresh]);
  const record = useStableCallback(
    async (
      current: Session,
      operation: Extract<BrowserTestCommand["action"], { kind: "record" }>["operation"],
    ) => {
      const result = await command({
        kind: "record",
        threadId: threadRef.threadId,
        ...current,
        operation,
      });
      return result?.recording;
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the selected tab's isolated recorder only during capture
  useEffect(() => {
    if (!session) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(current: Session) {
      const result = await record(current, "poll");
      if (disposed) return;
      if (result) {
        snapshotSet(result);
        if (result.picked !== undefined && picking !== null) {
          setCheck({ kind: "visible", target: result.picked, value: "" });
          return;
        }
      }
      timer = setTimeout(() => void poll(current), picking === null ? 1500 : 300);
    }
    void poll(session);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [record, session, picking]);
  const pending = data.runs?.some((r) => r.status === "queued" || r.status === "running");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sync progress from the environment while the results dialog is visible
  useEffect(() => {
    if (!open || !pending) return;
    const timer = setInterval(() => void refresh(), 1500);
    return () => clearInterval(timer);
  }, [open, pending, refresh]);
  const dismiss = useStableCallback(() => {
    setOpen(false);
    onDismiss?.();
  });
  const attaching = useRef<symbol | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate pending evidence reads when the results dialog closes or unmounts.
  useEffect(() => {
    if (!open) return;
    return () => {
      attaching.current = null;
    };
  }, [open]);
  const commitToDraft = useStableCallback((run: BrowserTestRun, target: ThreadId) => {
    if (!open || !targetOption || targetOption.id !== target) return;
    const targetRef = { environmentId, threadId: target };
    const drafts = useComposerDraftStore.getState();
    const report = browserTestReport(
      run,
      environmentId,
      browserTestRunLink(environmentId, threadRef.threadId, run.runId, resultLinkOrigin()),
    );
    drafts.setPrompt(
      targetRef,
      appendBrowserTestReport(drafts.getComposerDraft(targetRef)?.prompt ?? "", report),
    );
    dismiss();
  });
  const attachToDraft = async (run: BrowserTestRun) => {
    if (!targetOption || attaching.current) return;
    const request = Symbol();
    attaching.current = request;
    const result = await command({ kind: "list", runId: run.runId });
    if (attaching.current !== request) return;
    attaching.current = null;
    const verified = result?.runs?.find((current) => current.runId === run.runId);
    if (!verified) {
      setData({});
      if (result) setError(gt`This result is unavailable or you no longer have access.`);
      return;
    }
    commitToDraft(verified, targetOption.id);
  };
  const choose = (test: BrowserTestVersion | null) => {
    select(test);
    if (test) void refresh(test.id);
    setOrigin(test ? (browserTestOrigin(test.start) ?? "") : "");
    setValues({});
    setDraft(null);
    setError("");
  };
  const begin = async (index?: number) => {
    if (!tabId) return;
    setError("");
    setBusy(true);
    const current = { tabId, recordingId: SecureRandom.uuidV4Unsafe() };
    const start = await record(current, "start");
    setBusy(false);
    if (!start) return;
    setOpen(false);
    setExtra([]);
    setSensitive(false);
    snapshotSet(start);
    if (index !== undefined) {
      setPicking(index);
      await record(current, "pick");
    } else choose(null);
    setSession(current);
  };
  const finish = async () => {
    if (!session) return;
    const captured = (await record(session, "stop")) ?? snapshot;
    setSession(null);
    setPicking(null);
    setCheck(null);
    if (captured) {
      const steps = [...captured.steps];
      for (const item of extra.toReversed()) steps.splice(item.at, 0, item.step);
      const parameters = steps.some((s) => s.value === "{{SECRET}}")
        ? [{ name: "SECRET", kind: "secret" as const, value: "" }]
        : [];
      setDraft({ ...empty, start: captured.start, steps, parameters });
      if (captured.warning) setError(captured.warning);
    }
    setOpen(true);
  };
  const confirmPick = async (confirmed: boolean) => {
    if (!session || picking === null) return;
    if (picking >= 0 && draft) {
      await record(session, "stop");
      setSession(null);
      if (confirmed && check)
        setDraft({
          ...draft,
          steps: draft.steps.map((s, i) => (i === picking ? { ...s, target: check.target } : s)),
        });
      setOpen(true);
    } else {
      if (confirmed && check)
        setExtra([...extra, { at: snapshot?.steps.length ?? 0, step: check }]);
      await record(session, "resume");
    }
    setPicking(null);
    setCheck(null);
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    const result = await command({
      kind: "save",
      draft,
      ...(selected ? { base: { id: selected.id, version: selected.version } } : {}),
    });
    if (result?.tests?.[0]) {
      choose(result.tests[0]);
      await refresh();
    }
    setBusy(false);
  };
  const replay = async (
    target: { test: BrowserTestVersion; origin: string; runId?: string },
    input: Record<string, string>,
  ) => {
    setBusy(true);
    setError("");
    const result = await command({
      kind: "run",
      id: target.test.id,
      version: target.test.version,
      origin: target.origin,
      values: input,
      requestId: SecureRandom.uuidV4Unsafe(),
      ...(target.runId ? { previous: target.runId } : {}),
    });
    if (result) {
      if (target.runId) setRetry(null);
      else setValues({});
      await refresh();
    }
    setBusy(false);
  };
  const rules = data.rules?.filter((r) => r.id === selected?.id) ?? [];
  const remove = async (test: BrowserTestVersion) => {
    const sources = rules.map((r) => r.source).join(", ");
    if (
      !(await requestConfirmDialog(gt`Remove this test and its rules (${{ sources }})?`, {
        variant: "destructive",
      }))
    )
      return;
    if (await command({ kind: "remove", id: test.id, version: test.version })) {
      choose(null);
      await refresh();
    }
  };
  const problems = draft
    ? browserTestProblems(draft, {
        parameter: (number) =>
          gt`Parameter ${{ number }} needs a unique name. Use a secret parameter for credentials.`,
        missing: (where, name) => gt`${{ where }} needs a value for parameter ${{ name }}.`,
        literal: (where) => gt`Check ${{ where }} for invalid placeholders or sensitive values.`,
        address: (where) =>
          gt`Use a same-origin HTTP or HTTPS URL for ${{ where }} without credentials, query parameters or fragments.`,
        start: gt`Start page`,
        empty: gt`Add a step.`,
        step: (number) => gt`Step ${{ number }}`,
        selector: (where) => gt`Enter a selector without sensitive information for ${{ where }}.`,
        secret: (where) => gt`Use a secret parameter for ${{ where }}.`,
      })
    : [];
  const edit = (index: number, patch: Partial<BrowserTestStep>) => {
    if (draft)
      setDraft({
        ...draft,
        steps: draft.steps.map((s, i) => (index === i ? { ...s, ...patch } : s)),
      });
  };
  const move = (index: number, to: number | null) => {
    if (!draft) return;
    const steps = [...draft.steps];
    const [step] = steps.splice(index, 1);
    if (step && to !== null) steps.splice(to, 0, step);
    setDraft({ ...draft, steps });
  };
  const details = [title, environmentId, snapshot?.start].join(" · ");
  return (
    <>
      {session ? (
        <div className="flex items-center gap-1" aria-label={details}>
          <span className="max-w-28 truncate text-xs text-destructive">
            {title} · {(snapshot?.steps.length ?? 0) + extra.length}
          </span>
          {picking === null ? (
            <>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setPicking(-1);
                  void record(session, "pick");
                }}
                disabled={session.tabId !== tabId}
              >
                <T>Add check</T>
              </Button>
              <Button
                variant={sensitive ? "secondary" : "ghost"}
                size="xs"
                onClick={async () => {
                  if (await record(session, sensitive ? "normal" : "sensitive"))
                    setSensitive(!sensitive);
                }}
              >
                <T>Sensitive input</T>
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Stop recording test`}
                onClick={() => void finish()}
              >
                <Square className="text-destructive" />
              </Button>
            </>
          ) : (
            <Button size="xs" variant="ghost" onClick={() => void confirmPick(false)}>
              <T>Cancel pick</T>
            </Button>
          )}
        </div>
      ) : deepLinkRunId ? null : (
        <>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={!tabId || !browserTestOrigin(url) || busy}
            aria-label={gt`Record test`}
            title={gt`Record test`}
            onClick={() => void begin()}
          >
            <TestTube2 />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            title={gt`Project tests`}
            aria-label={gt`Project tests`}
            onClick={() => {
              setOpen(true);
              void refresh();
            }}
          >
            <ListChecks />
          </Button>
        </>
      )}
      {error && !open ? (
        <span role="alert" className="max-w-32 truncate text-destructive text-xs">
          {error}
        </span>
      ) : null}
      <Dialog
        open={check !== null}
        onOpenChange={(v) => {
          if (!v) void confirmPick(false);
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{picking === -1 ? gt`Add check` : gt`Change target`}</DialogTitle>
          </DialogHeader>
          {check ? (
            <DialogPanel>
              <Input
                aria-label={gt`CSS selector`}
                value={check.target}
                onChange={(e) => setCheck({ ...check, target: e.target.value })}
              />
              {picking === -1 ? (
                <Choice
                  items={checks}
                  labels={labels}
                  value={check.kind}
                  change={(kind) => setCheck({ ...check, kind })}
                />
              ) : null}
              {check.kind !== "visible" ? (
                <Input
                  placeholder={gt`Expected value`}
                  value={check.value}
                  onChange={(e) => setCheck({ ...check, value: e.target.value })}
                />
              ) : null}
              <Button disabled={!check.target} onClick={() => void confirmPick(true)}>
                <T>Confirm</T>
              </Button>
            </DialogPanel>
          ) : null}
        </DialogPopup>
      </Dialog>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) onDismiss?.();
        }}
      >
        <DialogPopup className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{selected?.name ?? gt`Project tests`}</DialogTitle>
            <DialogDescription>
              {title} · {environmentId}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {error && !retry ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {deepLinkPending ? (
              <p role="status" className="text-muted-foreground text-sm">
                <T>Loading…</T>
              </p>
            ) : null}
            {draft ? (
              <div className="space-y-3">
                <Input
                  placeholder={gt`Test name`}
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
                <Input
                  placeholder={gt`Start URL`}
                  value={draft.start}
                  onChange={(e) => setDraft({ ...draft, start: e.target.value })}
                />
                <label className="block text-xs">
                  <T>Step timeout in seconds</T>
                  <Input
                    type="number"
                    min={1}
                    max={60}
                    value={draft.timeout}
                    onChange={(e) => setDraft({ ...draft, timeout: Number(e.target.value) })}
                  />
                </label>
                {draft.steps.map((step, i) => (
                  <div
                    key={positionKey(i)}
                    className="flex flex-wrap items-center gap-1 rounded-lg border p-2 text-sm"
                  >
                    <span>{i + 1}.</span>
                    <Choice
                      labels={labels}
                      items={kinds}
                      value={step.kind}
                      change={(kind) =>
                        edit(i, { kind, value: "", ...(kind === "reload" ? { target: "" } : {}) })
                      }
                    />
                    {step.kind !== "reload" ? (
                      <div className="min-w-36 flex-1">
                        <Input
                          placeholder={step.kind === "navigate" ? gt`URL` : gt`CSS selector`}
                          value={step.target}
                          onChange={(e) => edit(i, { target: e.target.value })}
                        />
                      </div>
                    ) : null}
                    {!["reload", "navigate", "visible"].includes(step.kind) ? (
                      <div className="min-w-32 flex-1">
                        <Input
                          placeholder={
                            step.kind === "click"
                              ? gt`Link URL (optional)`
                              : gt`Input or expected value`
                          }
                          value={step.value}
                          onChange={(e) => edit(i, { value: e.target.value })}
                        />
                      </div>
                    ) : null}
                    {!["reload", "navigate"].includes(step.kind) ? (
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        disabled={!tabId}
                        aria-label={gt`Change target`}
                        onClick={() => void begin(i)}
                      >
                        <MousePointer2 />
                      </Button>
                    ) : null}
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={i === 0}
                      aria-label={gt`Move up`}
                      onClick={() => move(i, i - 1)}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={i === draft.steps.length - 1}
                      aria-label={gt`Move down`}
                      onClick={() => move(i, i + 1)}
                    >
                      <ArrowDown />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Delete step`}
                      onClick={() => move(i, null)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ))}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setDraft({ ...draft, steps: [...draft.steps, emptyStep] })}
                >
                  <T>Add step</T>
                </Button>
                <p className="text-muted-foreground text-xs">
                  <T>Use double braces around parameter names. Enter secrets only at replay.</T>
                </p>
                {draft.parameters.map((p, i) => {
                  const change = (patch: Partial<typeof p>) =>
                    setDraft({
                      ...draft,
                      parameters: draft.parameters.map((v, j) =>
                        i === j ? { ...v, ...patch } : v,
                      ),
                    });
                  return (
                    <div key={positionKey(i)} className="flex items-center gap-2">
                      <Input
                        placeholder={gt`Parameter name`}
                        value={p.name}
                        onChange={(e) => change({ name: e.target.value })}
                      />
                      <Choice
                        items={["default", "required", "secret"] as const}
                        labels={{
                          default: gt`Default`,
                          required: gt`Required`,
                          secret: gt`Secret`,
                        }}
                        value={p.kind}
                        change={(kind) => change({ kind, value: "" })}
                      />
                      {p.kind === "default" ? (
                        <Input
                          placeholder={gt`Default value`}
                          value={p.value}
                          onChange={(e) => change({ value: e.target.value })}
                        />
                      ) : null}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={gt`Remove parameter`}
                        onClick={() =>
                          setDraft({
                            ...draft,
                            parameters: draft.parameters.filter((_, j) => i !== j),
                          })
                        }
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  );
                })}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      parameters: [...draft.parameters, { name: "", value: "", kind: "required" }],
                    })
                  }
                >
                  <T>Add parameter</T>
                </Button>
                {problems.map((problem) => (
                  <p key={problem} className="text-xs text-destructive">
                    {problem}
                  </p>
                ))}
                <div className="flex gap-2">
                  <Button
                    disabled={!draft.name.trim() || !!problems.length || busy}
                    onClick={() => void save()}
                  >
                    <T>Save test</T>
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setDraft(null);
                      setError("");
                    }}
                  >
                    <T>Discard changes</T>
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {selected ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          choose(null);
                          void refresh("");
                        }}
                      >
                        <T>All tests</T>
                      </Button>
                      <code className="break-all text-xs">
                        {selected.id} · v{selected.version}
                      </code>
                      <Button size="sm" variant="outline" onClick={() => setDraft(selected)}>
                        <T>Edit</T>
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => download(selected)}>
                        <T>Export Playwright</T>
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void remove(selected)}>
                        <T>Remove</T>
                      </Button>
                    </div>
                    <ol className="list-inside list-decimal text-sm">
                      {selected.steps.map((s, i) => (
                        <li key={positionKey(i)} className="break-all">
                          {labels[s.kind]} {s.target} {s.value}
                        </li>
                      ))}
                    </ol>
                    <label className="block text-xs">
                      <T>Target origin on this environment</T>
                      <Input value={origin} onChange={(e) => setOrigin(e.target.value)} />
                    </label>
                    <code className="break-all text-xs">
                      {origin}
                      {URL.parse(selected.start)?.pathname}
                    </code>
                    <Parameters test={selected} values={values} setValues={setValues} />
                    <Button
                      disabled={busy}
                      onClick={() => void replay({ test: selected, origin }, values)}
                    >
                      <T>Run test</T>
                    </Button>
                    <div className="space-y-2 border-y py-3">
                      <p className="text-muted-foreground text-xs">
                        <T>
                          Rules use the origin and non-secret values above. Review them before
                          enabling or updating a rule.
                        </T>
                      </p>
                      {(["agent", "pr", "workflow"] as const).map((source) => (
                        <Rule
                          key={selected.id + source + selected.version}
                          test={selected}
                          source={source}
                          saved={rules.find((r) => r.source === source)}
                          save={async (rule, enabled) => {
                            if (
                              await command({
                                kind: "rule",
                                rule: {
                                  ...rule,
                                  origin,
                                  values: Object.fromEntries(
                                    Object.entries(values).filter(([key]) =>
                                      selected.parameters.some(
                                        (p) => p.name === key && p.kind !== "secret",
                                      ),
                                    ),
                                  ),
                                },
                                enabled,
                              })
                            )
                              await refresh();
                          }}
                        />
                      ))}
                    </div>
                  </div>
                ) : deepLinkRunId ? null : (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setDraft({ ...empty, start: recordedAddress(url) })}
                    >
                      <T>New test</T>
                    </Button>
                    {data.tests?.map((test) => (
                      <div
                        key={test.id}
                        className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-xs"
                      >
                        <Button variant="ghost" onClick={() => choose(test)}>
                          {test.name} · {versionLabel(test.version)}
                        </Button>
                        <span>
                          {data.rules
                            ?.filter((r) => r.id === test.id)
                            .map((r) => r.source + " v" + r.version)
                            .join(" · ")}
                        </span>
                        <span>
                          {data.runs?.find(
                            (r) => r.test.id === test.id && r.test.version === test.version,
                          )?.status ?? gt`Not run`}
                        </span>
                      </div>
                    ))}
                  </>
                )}
                <div className="flex items-center gap-2">
                  <h3 className="font-medium text-sm">
                    <T>Run history</T>
                  </h3>
                  <Button size="xs" variant="ghost" onClick={() => void refresh()}>
                    <T>Refresh</T>
                  </Button>
                </div>
                {data.runs && data.runs.length >= 30 && data.runs.length % 30 === 0 ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={async () => {
                      const before = data.runs?.at(-1)?.started;
                      if (!before) return;
                      const result = await command({
                        kind: "list",
                        before,
                        ...(selected ? { id: selected.id } : {}),
                      });
                      if (result)
                        setData({ ...data, runs: [...(data.runs ?? []), ...(result.runs ?? [])] });
                    }}
                  >
                    ↓ 30
                  </Button>
                ) : null}
                {data.runs
                  ?.filter((r) => !selected || r.test.id === selected.id)
                  .map((r) => (
                    <details
                      key={r.runId}
                      className="space-y-2 text-sm"
                      open={r.runId === deepLinkRunId ? true : undefined}
                    >
                      <summary className="cursor-pointer break-words">
                        {r.test.name} · {versionLabel(r.test.version)} · {r.source} · {r.status} ·{" "}
                        {r.completed}/{r.test.steps.length} · {r.build || gt`Unknown build`}
                      </summary>
                      <p className="text-muted-foreground text-xs">
                        {new Date(r.started).toLocaleString()} · #{r.attempt} · {elapsedLabel(r)} ·{" "}
                        {r.repository} {r.number} {r.requested} {r.workflowRun} {r.step}
                      </p>
                      {r.workflowRun ? (
                        <Link to="/workflows" search={{ env: environmentId, run: r.workflowRun }}>
                          {r.workflow} · {r.step}
                        </Link>
                      ) : null}
                      {r.prUrl && browserTestOrigin(r.prUrl) ? (
                        <a href={r.prUrl} target="_blank" rel="noreferrer">
                          {r.repository} #{r.number}
                        </a>
                      ) : null}
                      <pre className="whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
                        {browserTestReport(
                          r,
                          environmentId,
                          browserTestRunLink(
                            environmentId,
                            threadRef.threadId,
                            r.runId,
                            resultLinkOrigin(),
                          ),
                        )}
                      </pre>
                      <div className="flex flex-wrap gap-2">
                        {readOnly ? null : ["queued", "running"].includes(r.status) ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={async () => {
                              await command({ kind: "cancel", runId: r.runId });
                              await refresh();
                            }}
                          >
                            <T>Cancel run</T>
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              setError("");
                              setRetry({ run: r, values: {} });
                            }}
                          >
                            <T>Retry original version</T>
                          </Button>
                        )}
                        <Button size="sm" variant="outline" onClick={() => download(r.test)}>
                          <T>Export Playwright</T>
                        </Button>
                        <Select
                          value={targetThreadId}
                          onValueChange={(value) => {
                            if (value) setTargetThreadId(value as ThreadId);
                          }}
                        >
                          <SelectTrigger
                            size="sm"
                            aria-label={gt`Choose a thread`}
                            className="max-w-56"
                          >
                            <SelectValue>{targetLabel(targetOption)}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {targetOptions.map((option) => (
                              <SelectItem key={option.id} value={option.id}>
                                {targetLabel(option)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!targetOption}
                          onClick={() => attachToDraft(r)}
                        >
                          {targetOption?.id === threadRef.threadId ? (
                            <T>Add to current draft</T>
                          ) : (
                            <T>Add to selected draft</T>
                          )}
                        </Button>
                      </div>
                    </details>
                  ))}
              </>
            )}
          </DialogPanel>
          {retry ? (
            <Dialog
              open
              onOpenChange={(v) => {
                if (!v) setRetry(null);
              }}
            >
              <DialogPopup>
                <DialogHeader>
                  <DialogTitle>
                    <T>Retry original version</T>
                  </DialogTitle>
                  <DialogDescription>
                    {retry.run.test.name} · {versionLabel(retry.run.test.version)} · {environmentId}
                  </DialogDescription>
                </DialogHeader>
                <DialogPanel>
                  <code className="block break-all text-xs">
                    {retry.run.origin}
                    {URL.parse(retry.run.test.start)?.pathname}
                  </code>
                  <Parameters
                    test={retry.run.test}
                    values={retry.values}
                    setValues={(values) => setRetry({ ...retry, values })}
                  />
                  {error ? (
                    <p role="alert" className="text-sm text-destructive">
                      {error}
                    </p>
                  ) : null}
                  <div className="flex gap-2">
                    <Button
                      disabled={
                        busy ||
                        retry.run.test.parameters.some(
                          (p) =>
                            p.kind !== "default" &&
                            (!Object.hasOwn(retry.values, p.name) || !retry.values[p.name]),
                        )
                      }
                      onClick={() => void replay(retry.run, retry.values)}
                    >
                      <T>Confirm</T>
                    </Button>
                    <Button variant="ghost" onClick={() => setRetry(null)}>
                      <T>Cancel</T>
                    </Button>
                  </div>
                </DialogPanel>
              </DialogPopup>
            </Dialog>
          ) : null}
        </DialogPopup>
      </Dialog>
    </>
  );
}

function Rule({
  source,
  saved,
  test,
  save,
}: {
  source: BrowserTestRule["source"];
  saved: BrowserTestRule | undefined;
  test: BrowserTestVersion;
  save: (rule: BrowserTestRule, enabled: boolean) => Promise<void>;
}) {
  const gt = useGT();
  const [form, setForm] = useState<BrowserTestRule>(
    saved ?? {
      id: test.id,
      version: test.version,
      source,
      origin: "",
      repository: "",
      workflow: "",
      step: "",
      opened: true,
      updated: true,
      retry: false,
      values: {},
    },
  );
  const label = { pr: gt`Pull request`, agent: gt`Agent access`, workflow: gt`Workflow` }[source];
  return (
    <details className="space-y-2 text-sm">
      <summary className="cursor-pointer">
        {label} · {saved ? gt`Enabled` : gt`Off`} {saved ? "v" + saved.version : ""}
      </summary>
      {saved ? (
        <p className="break-all text-xs">
          {saved.origin} · {JSON.stringify(saved.values)}
        </p>
      ) : null}
      {source === "pr" ? (
        <>
          <Input
            value={form.repository}
            placeholder={gt`Host/owner/repository`}
            onChange={(e) => setForm({ ...form, repository: e.target.value })}
          />
          <label className="flex items-center gap-2">
            <Switch
              checked={form.opened}
              onCheckedChange={(opened) => setForm({ ...form, opened })}
            />
            <T>New pull requests</T>
          </label>
          <label className="flex items-center gap-2">
            <Switch
              checked={form.updated}
              onCheckedChange={(updated) => setForm({ ...form, updated })}
            />
            <T>Head updates</T>
          </label>
        </>
      ) : null}
      {source === "workflow" ? (
        <>
          <Input
            value={form.workflow}
            placeholder={gt`Workflow name`}
            onChange={(e) => setForm({ ...form, workflow: e.target.value })}
          />
          <Input
            value={form.step}
            placeholder={gt`Step name`}
            onChange={(e) => setForm({ ...form, step: e.target.value })}
          />
          <p className="text-muted-foreground text-xs">
            <T>Supply build in the workflow input. Checks run before this step.</T>
          </p>
        </>
      ) : null}
      {source !== "agent" ? (
        <label className="flex items-center gap-2">
          <Switch checked={form.retry} onCheckedChange={(retry) => setForm({ ...form, retry })} />
          <T>Retry startup once</T>
        </label>
      ) : null}
      <div className="flex gap-2">
        <Button
          size="xs"
          variant="outline"
          onClick={() => void save({ ...form, version: test.version }, true)}
        >
          {saved ? gt`Update rule` : gt`Enable`} · {versionLabel(test.version)}
        </Button>
        {saved ? (
          <Button size="xs" variant="ghost" onClick={() => void save(saved, false)}>
            <T>Disable</T>
          </Button>
        ) : null}
      </div>
    </details>
  );
}

function resultLinkOrigin() {
  return typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)
    ? window.location.origin
    : configuredHostedAppUrl();
}

export function BrowserTestResultLink({ threadRef }: { threadRef: ScopedThreadRef }) {
  const runId = useLocation({
    select: (location) => browserTestRunIdFromSearch(location.searchStr),
  });
  if (!runId) return null;
  return (
    <BrowserTestResultLinkDialog
      key={JSON.stringify([threadRef.environmentId, threadRef.threadId, runId])}
      threadRef={threadRef}
      runId={runId}
    />
  );
}

function BrowserTestResultLinkDialog({
  threadRef,
  runId,
}: {
  threadRef: ScopedThreadRef;
  runId: string;
}) {
  const navigate = useNavigate();
  const enabled = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId))?.settings
    .browserTestsEnabled;
  const permitted = useAtomValue(previewEnvironment.tests.permissionAtom(threadRef.environmentId));
  const workspace = useAtomValue(environmentThreadShells.threadWorkspaceAtom(threadRef));
  const projectId = workspace?.projectId;
  const project = useProject(
    projectId ? scopeProjectRef(threadRef.environmentId, projectId) : null,
  );
  const run = useAtomCommand(previewEnvironment.tests, { reportFailure: false });
  if (!projectId) return null;
  return (
    <ProjectTests
      key={JSON.stringify([runId, enabled, permitted])}
      readOnly={!enabled || !permitted}
      threadRef={threadRef}
      tabId={null}
      url=""
      deepLinkRunId={runId}
      onDismiss={() => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
          search: (previous: Record<string, unknown>) => {
            const { browserTestRun: _dismissed, ...rest } = previous;
            return rest;
          },
          replace: true,
        });
      }}
      title={project?.title ?? projectId}
      send={(action) =>
        run({ environmentId: threadRef.environmentId, input: { projectId, action } })
      }
    />
  );
}

export function PullRequestBrowserTests({
  environmentId,
  projectId,
  repository,
  number,
  sha,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  repository: string;
  number: number;
  sha: string;
}) {
  const enabled = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.settings
    .browserTestsEnabled;
  const permitted = useAtomValue(previewEnvironment.tests.permissionAtom(environmentId));
  const [runs, setRuns] = useState<readonly BrowserTestRun[]>([]);
  const run = useAtomCommand(previewEnvironment.tests);
  if (!enabled || !permitted) return null;
  return (
    <details
      className="text-xs"
      onToggle={async (e) => {
        if (!e.currentTarget.open) return;
        const result = await run({
          environmentId,
          input: { projectId, action: { kind: "list", pullRequest: { repository, number, sha } } },
        });
        if (result._tag === "Success") setRuns(result.value.runs ?? []);
      }}
    >
      <summary className="cursor-pointer">
        <T>Browser regression tests</T>
      </summary>
      {runs
        .filter((r) => r.number === number && r.repository === repository && r.requested === sha)
        .map((r) => (
          <pre className="whitespace-pre-wrap break-all" key={r.runId}>
            {browserTestReport(r, environmentId)}
          </pre>
        ))}
    </details>
  );
}
