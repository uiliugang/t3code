import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { parallelEditLabel } from "@t3tools/client-runtime/state/vcs";
import type {
  EditBlock,
  ParallelEdit,
  ParallelEditSnapshot,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ArrowUpRightIcon, FileDiffIcon, TriangleAlertIcon } from "lucide-react";
import { useContext, useEffect, useRef } from "react";
import { useRightPanelStore } from "~/rightPanelStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";

const selection = Atom.family((_key: string) =>
  Atom.make<string | null>(null).pipe(Atom.setIdleTTL(5000)),
);

function EditSummary({ edit }: { edit: ParallelEdit }) {
  const m = useMessages();
  return (
    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
      <span className={edit.overlap && !edit.reason ? "font-medium text-warning" : "font-medium"}>
        {parallelEditLabel(edit, m)}
      </span>
      <span data-privacy="title">
        {" "}
        · {edit.title} ({edit.peer.slice(-8)})
      </span>
      <span data-privacy="project">
        {" "}
        · {edit.repository} / {edit.path}
      </span>
    </span>
  );
}

export function ParallelEditBanner({
  thread,
  onOpen,
  inert,
}: {
  thread: ScopedThreadRef;
  onOpen: (() => void) | undefined;
  inert: boolean;
}) {
  const registry = useContext(RegistryContext);
  const gt = useGT();
  const snapshot = useAtomValue(
    vcsEnvironment.parallelEdits({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId },
    }),
  );
  const risks = snapshot?.edits.filter((edit) => edit.overlap && !edit.ignored);
  const first = risks?.[0];
  if (!first || !risks) return null;
  const open = () => {
    registry.set(selection(scopedThreadKey(thread)), risks.length === 1 ? first.id : null);
    useRightPanelStore.getState().open(thread, "diff");
    onOpen?.();
  };
  return (
    <ComposerBanner.Root
      variant="warning"
      detached
      data-parallel-edit-banner
      inert={inert}
      className="mb-2"
    >
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon>
          <TriangleAlertIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content className="@min-[560px]:basis-0">
          <span className="line-clamp-2">
            <EditSummary edit={first} />
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button variant="ghost" size="xs" onClick={open}>
            <FileDiffIcon />
            {risks.length > 1
              ? gt`Review overlaps (${{ count: risks.length }})`
              : gt`View both diffs`}
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

function Changes({
  blocks,
  cwd,
  path,
  title,
}: {
  blocks: readonly EditBlock[];
  cwd: string;
  path: string;
  title: string;
}) {
  const gt = useGT();
  return (
    <section className="min-w-0 space-y-1">
      <p data-privacy="title" className="font-medium [overflow-wrap:anywhere]">
        {title}
      </p>
      <p
        data-privacy="project"
        className="font-mono text-muted-foreground [overflow-wrap:anywhere]"
      >
        {cwd} / {path}
      </p>
      {blocks.length === 0 ? <p>{gt`No changed text lines`}</p> : null}
      {blocks.map((block) => (
        <pre
          key={`${block.before.start}:${block.after.start}`}
          data-privacy="message"
          className="overflow-auto rounded border border-border font-mono leading-5"
        >
          {block.removed.length ? (
            <div className="bg-destructive/10 text-destructive">
              {block.removed.map((line, i) => `- ${block.before.start + i}  ${line}`).join("\n")}
            </div>
          ) : null}
          {block.added.length ? (
            <div className="bg-success/10 text-success">
              {block.added.map((line, i) => `+ ${block.after.start + i}  ${line}`).join("\n")}
            </div>
          ) : null}
        </pre>
      ))}
    </section>
  );
}

function EditDetail({
  thread,
  id,
  onBack,
}: {
  thread: ScopedThreadRef;
  id: string;
  onBack: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const setIgnored = useAtomCommand(vcsEnvironment.setParallelEditIgnored);
  const resolve = useAtomCommand(vcsEnvironment.resolveParallelEdit);
  const { environmentId, threadId } = thread;
  const snapshot = useAtomValue(
    vcsEnvironment.parallelEdits({ environmentId, input: { threadId, detailId: id } }),
  );
  const edit = snapshot?.edits[0];
  const detail = snapshot?.detail;
  const pendingOpen = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a late authorization reply must not navigate after the panel closes
  useEffect(() => () => pendingOpen.current?.abort(), []);
  const openPeer = async () => {
    pendingOpen.current?.abort();
    const controller = new AbortController();
    pendingOpen.current = controller;
    const result = await resolve(
      { environmentId, input: { threadId, id } },
      { signal: controller.signal },
    );
    if (
      controller.signal.aborted ||
      result._tag !== "Success" ||
      !result.value ||
      result.value !== edit?.peer
    )
      return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value)),
    });
  };
  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
      <Button size="xs" variant="ghost" onClick={onBack}>
        <ArrowLeftIcon />
        {gt`Back to files`}
      </Button>
      {!edit ? (
        <p>{snapshot ? gt`This edit is no longer shared.` : gt`Checking edits…`}</p>
      ) : (
        <>
          <p>
            <EditSummary edit={edit} />
          </p>
          {edit.base ? (
            <p data-privacy="project" className="break-all font-mono">
              {gt`Baseline: ${{ commit: edit.base }}`} · {edit.original}
            </p>
          ) : null}
          {edit.reason === "pending" ? null : (
            <div className="flex flex-wrap gap-2">
              {edit.overlap && !edit.reason ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void setIgnored({
                      environmentId,
                      input: { threadId, id, ignored: !edit.ignored },
                    })
                  }
                >
                  {edit.ignored ? gt`Restore warning` : gt`Ignore this overlap`}
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onClick={() => void openPeer()}>
                {gt`Open other thread`}
                <ArrowUpRightIcon />
              </Button>
            </div>
          )}
          {detail ? (
            <>
              <Changes
                title={gt`Current thread`}
                cwd={edit.cwd}
                path={edit.path}
                blocks={detail.current}
              />
              <Changes
                title={`${edit.title} (${edit.peer.slice(-8)})`}
                cwd={edit.peerCwd}
                path={edit.peerPath}
                blocks={detail.other}
              />
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

export function ParallelEditFiles({
  thread,
  snapshot,
  selected,
}: {
  thread: ScopedThreadRef;
  snapshot: ParallelEditSnapshot;
  selected: string | null;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const select = (id: string | null) => registry.set(selection(scopedThreadKey(thread)), id);
  if (selected)
    return (
      <EditDetail
        key={`${scopedThreadKey(thread)}:${selected}`}
        id={selected}
        thread={thread}
        onBack={() => select(null)}
      />
    );
  if (!snapshot.edits.length && !snapshot.limited) return null;
  return (
    <div className="max-h-40 shrink-0 overflow-y-auto border-b border-border px-3 py-1 text-xs">
      {snapshot.limited ? (
        <p className="py-1 text-muted-foreground">{gt`Parallel edit check is incomplete.`}</p>
      ) : null}
      {snapshot.edits.map((edit) => (
        <button
          type="button"
          key={edit.id}
          onClick={() => select(edit.id)}
          className="flex w-full items-start gap-2 rounded px-1 py-1.5 text-left hover:bg-muted"
        >
          <FileDiffIcon className="mt-0.5 size-3.5 shrink-0" />
          <EditSummary edit={edit} />
        </button>
      ))}
    </div>
  );
}

export function useParallelEditFiles(thread: ScopedThreadRef | null) {
  const snapshot = useAtomValue(
    vcsEnvironment.parallelEdits(
      thread
        ? {
            environmentId: thread.environmentId,
            input: { threadId: thread.threadId },
          }
        : null,
    ),
  );
  const selected = useAtomValue(selection(thread ? scopedThreadKey(thread) : ""));
  return { snapshot, selected: snapshot ? selected : null };
}
