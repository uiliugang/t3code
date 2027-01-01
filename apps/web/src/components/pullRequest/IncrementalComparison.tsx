import { useAtomValue } from "@effect/atom-react";
import { fileDiffRows } from "@t3tools/client-runtime/review-guide-tour";
import type {
  EnvironmentId,
  PullRequestCommit,
  PullRequestComparison,
  PullRequestDetailView,
  PullRequestReviewThread,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { use, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { IncrementalReviewContext } from "./IncrementalReviewSession";
import {
  comparisonModel,
  shortReviewSha,
  type ReviewSelection,
  type resolveReviewRange,
} from "./incrementalComparison.logic";

export function ReviewRangePicker({
  commits,
  baseline,
  head,
  onApply,
  onCancel,
}: {
  commits: readonly PullRequestCommit[];
  baseline: string | null;
  head: string;
  onApply: (range: ReviewSelection) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [from, setFrom] = useState(
    commits.find((c) => c.oid === baseline && c.oid !== head)?.oid ?? commits[0]?.oid ?? "",
  );
  const [to, setTo] = useState(head);
  const index = (sha: string) =>
    sha === head ? commits.length : commits.findIndex((c) => c.oid === sha);
  const versions = commits.some((commit) => commit.oid === head)
    ? commits
    : [...commits, { oid: head, messageHeadline: gt`PR head` }];
  const select = (label: string, sha: string, set: (sha: string) => void) => (
    <div className="grid min-w-0 gap-1">
      <span className="text-sm font-medium">{label}</span>
      <Select value={sha} onValueChange={(value) => value && set(value)}>
        <SelectTrigger aria-label={label} className="w-full min-w-0">
          <span className="truncate" data-privacy="title">
            {versions.find((c) => c.oid === sha)?.messageHeadline}
          </span>
        </SelectTrigger>
        <SelectPopup>
          {versions.map((commit) => (
            <SelectItem key={commit.oid} value={commit.oid}>
              <span className="flex min-w-0 items-center gap-2">
                <code>{shortReviewSha(commit.oid, commits)}</code>
                <span className="max-w-64 truncate" data-privacy="title">
                  {commit.messageHeadline}
                </span>
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      <code className="select-text break-all text-xs text-muted-foreground">{sha}</code>
    </div>
  );
  const invalid = index(from) < 0 || index(from) >= index(to);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Compare two versions`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            {select(gt`Start version`, from, setFrom)}
            {select(gt`End version`, to, setTo)}
            {invalid ? (
              <p className="text-sm text-warning-foreground">{gt`Choose an end version after the start version.`}</p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>{gt`Cancel`}</Button>
          <Button
            disabled={invalid}
            onClick={() => onApply({ mode: "manual", from, to, headAtSelection: head })}
          >{gt`Compare`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ComparisonFile({
  entry,
  renderThread,
}: {
  entry: ReturnType<typeof comparisonModel>["entries"][number];
  renderThread: (thread: PullRequestReviewThread) => ReactNode;
}) {
  const gt = useGT();
  const { file, path, oldPath, related, additions, deletions, withheld } = entry;
  const rows = Map.groupBy(fileDiffRows(file), (row) => row.hunk);
  const status =
    file.type === "new"
      ? gt`Added`
      : file.type === "deleted"
        ? gt`Deleted`
        : file.type === "rename-pure" || file.type === "rename-changed"
          ? gt`Renamed`
          : gt`Modified`;
  return (
    <details
      open
      className="overflow-hidden rounded-md border border-border/70 [content-visibility:auto]"
    >
      <summary className="cursor-pointer bg-muted/40 px-3 py-2 text-xs">
        <span className="mr-2 text-muted-foreground">{status}</span>
        <code className="break-all">{oldPath !== path ? `${oldPath} → ${path}` : path}</code>
        {!withheld ? (
          <span className="ml-3 font-mono tabular-nums">
            <span className="text-success-foreground">+{additions}</span>{" "}
            <span className="text-destructive-foreground">−{deletions}</span>
          </span>
        ) : null}
      </summary>
      {withheld ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {gt`No text hunks or line counts available. The file may be binary, empty or too large.`}
        </p>
      ) : null}
      {[...rows].map(([index, lines]) => (
        <div
          key={index}
          data-review-item=""
          className="overflow-auto border-t border-border/60 font-mono text-xs leading-5"
        >
          <div className="min-w-max whitespace-pre">
            {lines.map((row) => (
              <div
                key={`${row.oldLine}:${row.newLine}`}
                className={cn(
                  row.kind === "addition" && "bg-diff-addition/10",
                  row.kind === "deletion" && "bg-diff-deletion/10",
                )}
              >
                <span className="inline-block w-12 select-none text-right text-muted-foreground">
                  {row.oldLine}
                </span>
                <span className="inline-block w-12 select-none text-right text-muted-foreground">
                  {row.newLine}
                </span>
                <span className="inline-block w-7 select-none text-center">
                  {row.kind === "addition" ? "+" : row.kind === "deletion" ? "-" : " "}
                </span>
                {row.text.replace(/\r?\n$/, "")}
              </div>
            ))}
          </div>
        </div>
      ))}
      {related.map((thread) => {
        const url = thread.comments[0]?.url;
        return (
          <section key={thread.id} data-review-item="" className="border-t border-border/60 p-2">
            <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <code>
                {thread.path}
                {thread.line !== null ? `:${thread.line}` : ""}
              </code>
              {thread.side === "left" ? gt`Original left side` : gt`Original right side`}
              {thread.isOutdated
                ? gt`Outdated discussion`
                : thread.line === null
                  ? gt`The original line is unknown.`
                  : gt`The line in these versions cannot be verified.`}
              {url && /^https?:\/\//i.test(url) ? (
                <a
                  className="underline"
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                >{gt`Open original discussion`}</a>
              ) : null}
            </div>
            {renderThread(thread)}
          </section>
        );
      })}
    </details>
  );
}

interface ComparisonPage {
  readonly cursor?: string;
  readonly value: PullRequestComparison;
}

interface ComparisonRequest {
  readonly cursor?: string;
  readonly advance?: boolean;
  readonly threads?: boolean;
}

export function IncrementalComparison({
  range,
  environmentId,
  detail,
  scrollerRef,
  renderThread,
  onUpdate,
}: {
  range: NonNullable<ReturnType<typeof resolveReviewRange>>;
  environmentId: EnvironmentId;
  detail: PullRequestDetailView;
  scrollerRef: (node: HTMLDivElement | null) => void;
  renderThread: (thread: PullRequestReviewThread) => ReactNode;
  onUpdate: () => void;
}) {
  const gt = useGT();
  const session = use(IncrementalReviewContext);
  const compare = useAtomCommand(pullRequestEnvironment.compare, { reportFailure: false });
  const [pages, setPages] = useState<readonly ComparisonPage[]>([]);
  const [request, setRequest] = useState<ComparisonRequest>({});
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(true);
  const [current, setCurrent] = useState(-1);
  const scroller = useRef<HTMLDivElement>(null);
  const bindings = useAtomValue(primaryServerKeybindingsAtom);
  const free = (key: string) =>
    !bindings.some(
      ({ shortcut }) =>
        shortcut.key === key &&
        !shortcut.modKey &&
        !shortcut.metaKey &&
        !shortcut.ctrlKey &&
        !shortcut.shiftKey &&
        !shortcut.altKey,
    );
  const canNext = free("j");
  const canPrevious = free("k");
  const { from, to } = range;
  const active = from !== null && from !== to;
  const model = comparisonModel(pages.map((entry) => entry.value));
  const load = useEffectEvent(async (signal: AbortSignal, cursor?: string) => {
    if (!session || !from || from === to) return;
    return compare(
      {
        environmentId,
        input: {
          ...session.accountRef,
          from,
          to,
          ...(session.progress ? { checkpoint: session.progress } : {}),
          ...(cursor ? { cursor } : {}),
        },
      },
      { signal },
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each immutable range owns its request and aborts it on exit
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal, request.cursor).then((result) => {
      if (controller.signal.aborted || !result) return;
      setPending(false);
      if (result._tag === "Failure") {
        setFailed(true);
        return;
      }
      const page = result.value;
      setPages((previous) => {
        if (request.threads) {
          if (previous.length === 0) return [{ value: page }];
          return previous.map((entry) => ({
            ...entry,
            value: {
              ...entry.value,
              threads: page.threads,
              threadsIncomplete: page.threadsIncomplete,
              historyRewritten: page.historyRewritten,
            },
          }));
        }
        return request.cursor
          ? [...previous, { cursor: request.cursor, value: page }]
          : [{ value: page }];
      });
      if (request.advance && comparisonModel([page]).total) setCurrent((index) => index + 1);
      if (!request.cursor && !request.threads) setCurrent(-1);
    });
    return () => controller.abort();
  }, [request]);
  const next = pages.at(-1)?.value.nextCursor;
  const loading = active && pending;
  const readPage = (cursor?: string | null, advance = false, threads = false) => {
    setPending(true);
    setFailed(false);
    setRequest({
      ...(cursor ? { cursor } : {}),
      ...(advance ? { advance: true } : {}),
      ...(threads ? { threads: true } : {}),
    });
  };
  const refreshThreads = () => {
    if (loading || pages.length === 0) return;
    readPage(pages.at(-1)?.cursor, false, true);
  };
  const move = (delta: number) => {
    if (!model.total || loading) return;
    const destination = current < 0 ? (delta > 0 ? 0 : model.total - 1) : current + delta;
    if (destination >= model.total && next && !loading) readPage(next, true);
    else if (destination >= 0 && destination < model.total) setCurrent(destination);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal the selected hunk or discussion even in a manually collapsed file
  useEffect(() => {
    const target = scroller.current?.querySelectorAll<HTMLElement>("[data-review-item]")[current];
    if (!target) return;
    const file = target.closest("details");
    if (file) file.open = true;
    target.setAttribute("aria-current", "true");
    target.scrollIntoView({ block: "center" });
    return () => target.removeAttribute("aria-current");
  }, [current]);
  const version = (sha: string) => (
    <SharedTooltipTrigger render={<span className="min-w-0 truncate" />} label={sha}>
      <code>{shortReviewSha(sha, detail.commits)}</code>{" "}
      <span data-privacy="title">{detail.commits.find((c) => c.oid === sha)?.messageHeadline}</span>
    </SharedTooltipTrigger>
  );
  const rewritten = pages.some((page) => page.value.historyRewritten);
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        const target = event.target as HTMLElement;
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          !event.currentTarget.contains(target) ||
          target.closest(
            "input, textarea, select, [contenteditable=true], [role=menu], [role=dialog], [role=combobox]",
          ) ||
          target.ownerDocument.querySelector("[aria-modal=true], [role=menu], [role=listbox]")
        )
          return;
        if (!model.total || !((event.key === "j" && canNext) || (event.key === "k" && canPrevious)))
          return;
        event.preventDefault();
        event.stopPropagation();
        move(event.key === "j" ? 1 : -1);
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-4 py-2 text-xs">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-2">
          {from ? (
            <>
              {version(from)}
              <span aria-hidden>→</span>
            </>
          ) : null}
          {version(to)}
        </div>
        {active && pages.length && !rewritten ? (
          <span className="font-mono tabular-nums">
            {gt`${{ count: model.entries.length }} files`} +{model.additions} −{model.deletions}
            {next || model.incomplete ? gt` (partial)` : null}
          </span>
        ) : null}
        <div className="flex items-center gap-1">
          <Button size="xs" variant="outline" disabled={!model.total} onClick={() => move(-1)}>
            {gt`Previous item`}
            {canPrevious ? <kbd>K</kbd> : null}
          </Button>
          <Button size="xs" variant="outline" disabled={!model.total} onClick={() => move(1)}>
            {gt`Next item`}
            {canNext ? <kbd>J</kbd> : null}
          </Button>
          <span aria-live="polite">
            {current >= 0 && current < model.total
              ? current === model.total - 1 &&
                !next &&
                !model.incomplete &&
                !model.incompleteThreads &&
                !failed &&
                !loading
                ? gt`Last item`
                : current === 0
                  ? gt`First item`
                  : `${current + 1}/${model.total}`
              : null}
          </span>
        </div>
      </div>
      <div
        ref={(node) => {
          scroller.current = node;
          scrollerRef(node);
        }}
        tabIndex={0}
        data-workspace-focus-default
        className="min-h-0 flex-1 space-y-3 overflow-auto px-4 pt-3 pb-20 text-sm outline-none [&_[aria-current=true]]:ring-2 [&_[aria-current=true]]:ring-inset [&_[aria-current=true]]:ring-primary"
      >
        {detail.headSha &&
        detail.headSha !== to &&
        (range.mode === "since" || range.headAtSelection !== detail.headSha) ? (
          <Button
            size="xs"
            variant="secondary"
            onClick={onUpdate}
          >{gt`New commits available. Compare with the new head`}</Button>
        ) : null}
        {!from ? (
          <p>
            {session?.progress
              ? gt`No review recorded yet. View the full diff, then mark it reviewed or submit a review.`
              : gt`A verified personal account is needed to resume a review.`}
          </p>
        ) : from === to ? (
          <p>{gt`Already reviewed the current version`}</p>
        ) : rewritten ? (
          <p>{gt`History was rewritten. The start commit is not an ancestor of the end commit. Review the full diff to set a new baseline.`}</p>
        ) : (
          <>
            {detail.capabilities.review.inlineComment ? (
              <p className="text-xs text-muted-foreground">{gt`Switch to All commits to write inline comments. Your drafts are preserved.`}</p>
            ) : null}
            {model.incomplete ? (
              <p>{gt`Some changes are unavailable. Counts cover only the displayed text.`}</p>
            ) : null}
            {model.incompleteThreads && !(failed && request.threads) ? (
              <div>
                {gt`Some discussions or replies could not be loaded.`}{" "}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={loading}
                  onClick={refreshThreads}
                >{gt`Retry`}</Button>
              </div>
            ) : null}
            {!loading && !failed && !next && !model.incomplete && !model.entries.length ? (
              <p>{gt`No net changes between these versions`}</p>
            ) : null}
            {model.entries.map((entry) => (
              <ComparisonFile
                key={JSON.stringify([entry.oldPath, entry.path, entry.file.type])}
                entry={entry}
                renderThread={renderThread}
              />
            ))}
            {model.raw.map((text) => (
              <pre key={text.slice(0, 100)} className="overflow-auto text-xs">
                {text}
              </pre>
            ))}
            {loading ? (
              <p role="status">{gt`Loading changes…`}</p>
            ) : failed ? (
              <div>
                {pages.length
                  ? request.threads
                    ? gt`Some discussions or replies could not be loaded.`
                    : gt`The remaining files could not be loaded.`
                  : gt`Could not verify or read ${{ from }} → ${{ to }}. Your saved version has not changed.`}{" "}
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => readPage(request.cursor, request.advance, request.threads)}
                >{gt`Retry`}</Button>
              </div>
            ) : next ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => readPage(next)}
              >{gt`Load more files`}</Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
