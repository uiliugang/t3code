import { useAtomValue } from "@effect/atom-react";
import {
  repositorySectionForPath,
  type TurnDiffSection,
} from "@t3tools/client-runtime/state/thread-repositories";
import type {
  EnvironmentId,
  SelectiveUndoBlock,
  SelectiveUndoInput,
  SelectiveUndoResult,
  SelectiveUndoScope,
  SelectiveUndoSelection,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { Undo2Icon } from "lucide-react";
import {
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { useEnvironmentSessionId } from "~/state/session";
import { reviewEnvironment } from "~/state/review";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  getProjectFileQueryAtom,
  getUnsavedProjectFile,
  clearProjectFileQueryData,
} from "../files/projectFilesQueryState";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

type Hunk = NonNullable<SelectiveUndoSelection["hunk"]>;
interface UndoTarget {
  scope: SelectiveUndoScope;
  environmentId: EnvironmentId;
  title: string;
  paths: readonly string[];
  sections: readonly TurnDiffSection[];
  truncated: boolean;
  refresh: () => void;
}

const UndoContext = createContext<{
  preview: (path: string, hunk?: Hunk) => void;
  disabled: boolean;
  undone: readonly string[];
} | null>(null);

export function UndoChange({ path, hunk }: { path: string; hunk?: Hunk }) {
  const gt = useGT();
  const undo = use(UndoContext);
  if (!undo) return null;
  const label = hunk ? gt`Undo this hunk` : gt`Undo this file’s turn changes`;
  return (
    <span className="inline-flex items-center gap-1">
      {!hunk && undo.undone.includes(path) ? (
        <span className="text-2xs text-muted-foreground">
          <T>Undo available to restore</T>
        </span>
      ) : null}
      <Button
        size={hunk ? "xs" : "icon-xs"}
        variant="ghost-muted"
        title={label}
        aria-label={label}
        disabled={undo.disabled}
        onClick={(event) => {
          event.stopPropagation();
          undo.preview(path, hunk);
        }}
      >
        <Undo2Icon />
        {hunk ? label : null}
      </Button>
    </span>
  );
}

function visibleWhitespace(text: string) {
  return text
    .replaceAll("\t", "⇥")
    .replaceAll(" ", "·")
    .replaceAll("\r", "␍")
    .replaceAll("\n", "↵\n");
}

function BlockPreview({ block, restoring }: { block: SelectiveUndoBlock; restoring: boolean }) {
  const gt = useGT();
  const labels = {
    ready: restoring ? gt`Will restore` : gt`Will undo`,
    applied: restoring ? gt`Restored` : gt`Undone`,
    unchanged: gt`Already matches. No changes needed.`,
    committed: gt`Kept because this change was committed.`,
    staged: gt`Kept because this change overlaps staged content.`,
    retained: gt`Kept edits outside the recorded tool changes.`,
    unattributed: gt`Cannot verify who made this change.`,
    conflict: gt`A later edit overlaps this change.`,
    ambiguous: gt`Cannot uniquely locate this change.`,
    unsupported: gt`Only complete text changes to regular files in this checkout are supported.`,
    incomplete: gt`The complete change is unavailable.`,
    unmerged: gt`Resolve the Git conflict first.`,
    failed: gt`Could not safely write this file.`,
    skipped: gt`Skipped after an earlier failure.`,
    uncertain: gt`Result unverified. Check the workspace before continuing.`,
  };
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">
        {block.line ? gt`Line ${{ line: block.line }}` : null} {labels[block.status]}
      </div>
      {block.current || block.proposed ? (
        <div className="overflow-auto rounded border font-mono text-xs">
          <pre className="bg-diff-deletion/10 px-2 py-1">
            {visibleWhitespace(block.current) || "∅"}
          </pre>
          <pre className="bg-diff-addition/10 px-2 py-1">
            {visibleWhitespace(block.proposed) || "∅"}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export function SelectiveUndoBoundary({
  target,
  children,
}: {
  target: UndoTarget | null;
  children: ReactNode;
}) {
  if (!target) return children;
  return (
    <AuthorizedUndo
      key={JSON.stringify([
        target.environmentId,
        target.scope,
        target.sections.map((section) => section.key),
      ])}
      target={target}
    >
      {children}
    </AuthorizedUndo>
  );
}

function AuthorizedUndo({ target, children }: { target: UndoTarget; children: ReactNode }) {
  const sessionId = useEnvironmentSessionId(target.environmentId);
  const allowed = useAtomValue(
    reviewEnvironment.selectiveUndo.permissionAtom(target.environmentId),
  );
  if (!allowed || target.truncated)
    return (
      <>
        <p className="border-b px-3 py-1 text-xs text-muted-foreground">
          {target.truncated ? (
            <T>Undo needs a complete turn diff.</T>
          ) : (
            <T>Undo requires file read and write access.</T>
          )}
        </p>
        {children}
      </>
    );
  return (
    <UndoPanel key={sessionId} target={target}>
      {children}
    </UndoPanel>
  );
}

function UndoPanel({ target, children }: { target: UndoTarget; children: ReactNode }) {
  const { environmentId, paths, sections } = target;
  const gt = useGT();
  const execute = useAtomCommand(reviewEnvironment.selectiveUndo);
  const [selected, setSelected] = useState<string[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [dialog, setDialog] = useState<SelectiveUndoResult>();
  const [receipts, setReceipts] = useState<ReadonlyMap<string | null, SelectiveUndoResult>>(
    new Map(),
  );
  const [scope, setScope] = useState(target.scope);
  const resolve = (path: string) => {
    const entry = repositorySectionForPath(sections, path);
    return { repository: entry?.section.repositoryPath ?? null, path: entry?.path ?? path };
  };
  const displayPath = (repository: string | null, path: string) => {
    const prefix = sections.find((section) => section.repositoryPath === repository)?.relativePath;
    return prefix ? prefix + "/" + path : path;
  };
  const repositories = sections.length ? sections.map((section) => section.repositoryPath) : [null];
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const pendingStatus = useRef(new Map<string | null, symbol>());
  const readReceipt = async (repositoryPath: string | null, signal?: AbortSignal) => {
    const id = Symbol();
    pendingStatus.current.set(repositoryPath, id);
    const response = await execute(
      {
        environmentId,
        input: { scope: { ...target.scope, repositoryPath }, request: { type: "status" } },
      },
      signal ? { signal } : undefined,
    );
    if (signal?.aborted || pendingStatus.current.get(repositoryPath) !== id) return;
    pendingStatus.current.delete(repositoryPath);
    setReceipts((previous) => {
      const next = new Map(previous);
      if (response._tag === "Success") next.set(repositoryPath, response.value);
      else next.delete(repositoryPath);
      return next;
    });
  };
  const refreshReceipts = useEffectEvent((signal: AbortSignal) => {
    for (const repositoryPath of repositories) void readReceipt(repositoryPath, signal);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the server receipt after a lost reply without replaying a write. The boundary keys scope and repositories.
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    refreshReceipts(controller.signal);
    return () => controller.abort();
  }, [connected]);

  const toggle = async (path: string) => {
    if (selected.includes(path)) {
      setSelected(selected.filter((item) => item !== path));
      return;
    }
    if (selected[0] && resolve(selected[0]).repository !== resolve(path).repository) {
      if (
        await requestConfirmDialog(
          gt`Undo is limited to one repository. Clear your selection and switch repositories?`,
        )
      )
        setSelected([path]);
      return;
    }
    setSelected([...selected, path]);
  };

  const send = async (repositoryPath: string | null, request: SelectiveUndoInput["request"]) => {
    if (busy) return;
    const nextScope = { ...target.scope, repositoryPath };
    const confirming = request.type === "confirm";
    if (confirming && (!dialog || dialog.token !== request.token)) return;
    const hasDraft = (value: SelectiveUndoResult) =>
      value.files.some(
        (file) =>
          getUnsavedProjectFile(environmentId, value.repository, file.path) ||
          getUnsavedProjectFile(
            environmentId,
            value.workspace,
            displayPath(repositoryPath, file.path),
          ),
      );
    if (confirming && dialog && hasDraft(dialog)) {
      setError(gt`Save or discard your unsaved edits before continuing.`);
      setDialog(undefined);
      return;
    }
    setBusy(true);
    setError(undefined);
    setScope(nextScope);
    const response = await execute({ environmentId, input: { scope: nextScope, request } });
    pendingStatus.current.delete(repositoryPath);
    setBusy(false);
    if (response._tag !== "Success") {
      setDialog(undefined);
      if (confirming) {
        target.refresh();
        if (connected) void readReceipt(repositoryPath);
      }
      setError(
        confirming
          ? gt`Result unverified. Check the workspace before continuing.`
          : gt`Unable to verify this turn or workspace. Reopen the diff and try again.`,
      );
      return;
    }
    const value = response.value;
    setReceipts((previous) => new Map(previous).set(repositoryPath, value));
    if (confirming) {
      for (const file of value.files) {
        if (!file.blocks.some((block) => block.status === "applied")) continue;
        for (const [cwd, path] of [
          [value.repository, file.path],
          [value.workspace, displayPath(repositoryPath, file.path)],
        ] as const) {
          if (!getUnsavedProjectFile(environmentId, cwd, path)) {
            clearProjectFileQueryData(environmentId, cwd, path);
            appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, path));
          }
        }
      }
      target.refresh();
      if (!value.stale) setSelected([]);
    } else if (hasDraft(value)) {
      setDialog(undefined);
      setError(gt`Save or discard your unsaved edits before continuing.`);
      return;
    }
    setDialog(value);
  };

  const preview = (files: string[], hunk?: Hunk) => {
    if (!files[0]) return;
    const repository = resolve(files[0]).repository;
    if (files.some((file) => resolve(file).repository !== repository)) return;
    void send(repository, {
      type: "preview",
      files: files.map((file) => ({ path: resolve(file).path, hunk })),
    });
  };
  const ready =
    dialog?.files.flatMap((file) =>
      file.blocks.filter((block) => block.status === "ready" || block.status === "applied"),
    ) ?? [];
  const count =
    dialog?.files.filter((file) =>
      file.blocks.some((block) => block.status === "ready" || block.status === "applied"),
    ).length ?? 0;
  const undone = [...receipts].flatMap(([repository, receipt]) =>
    receipt.restorePaths.map((path) => displayPath(repository, path)),
  );
  return (
    <UndoContext value={{ disabled: busy, undone, preview: (path, hunk) => preview([path], hunk) }}>
      <div className="space-y-1 border-b px-2 py-1 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          <Button
            size="xs"
            variant="ghost-muted"
            aria-expanded={selecting}
            onClick={() => setSelecting(!selecting)}
          >
            {gt`Select files (${{ count: selected.length }})`}
          </Button>
          {selecting || selected.length ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !selected.length}
              onClick={() => preview(selected)}
            >
              <T>Undo selected files’ turn changes</T>
            </Button>
          ) : null}
          {repositories.map((repository) => {
            const receipt = receipts.get(repository)?.receipt;
            if (!receipt) return null;
            return (
              <Button
                key={repository ?? ""}
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void send(repository, { type: "restore", receipt })}
              >
                <T>Restore last changes</T>
                {repositories.length > 1
                  ? sections.find((section) => section.repositoryPath === repository)?.name
                  : null}
              </Button>
            );
          })}
          {busy ? (
            <span role="status">
              <T>Checking workspace…</T>
            </span>
          ) : null}
        </div>
        {selecting ? (
          <div className="max-h-36 overflow-auto">
            {paths.map((path) => (
              <label key={path} className="flex items-center gap-2 px-2 py-1">
                <Checkbox
                  checked={selected.includes(path)}
                  disabled={busy || (selected.length >= 32 && !selected.includes(path))}
                  onCheckedChange={() => void toggle(path)}
                />
                <span className="truncate font-mono" data-privacy="project">
                  {path}
                </span>
              </label>
            ))}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {children}
      {dialog ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDialog(undefined);
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                {dialog.restoring ? gt`Restore last changes` : gt`Undo turn changes`}
              </DialogTitle>
              <DialogDescription>
                <span data-privacy="title">{target.title}</span> ·{" "}
                {gt`Turn ${{ count: scope.turnCount }}`} ·{" "}
                {gt`${{ count }} files, ${{ blocks: ready.length }} hunks`}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div
                className="space-y-1 break-all text-xs text-muted-foreground"
                data-privacy="project"
              >
                <p>{gt`Workspace ${{ path: dialog.workspace }}`}</p>
                <p>{gt`Repository ${{ path: dialog.repository }}`}</p>
              </div>
              {dialog.stale ? (
                <p role="alert">
                  <T>The workspace changed. Review a new preview before continuing.</T>
                </p>
              ) : null}
              {!dialog.restoring && (dialog.replacesReceipt ?? dialog.receipt) && dialog.token ? (
                <p>
                  <T>This will replace the previous restore entry.</T>
                </p>
              ) : null}
              <p className="text-xs">
                {dialog.restoring
                  ? gt`Current content / After restore`
                  : gt`Current content / After undo`}
              </p>
              {dialog.files.map((file) => (
                <section key={file.path} className="space-y-2">
                  <h4 className="break-all font-mono text-sm" data-privacy="project">
                    {file.action === "create"
                      ? gt`Create ${{ path: file.path }}`
                      : file.action === "remove"
                        ? gt`Remove ${{ path: file.path }}`
                        : file.path}
                  </h4>
                  {file.blocks.map((block) => (
                    <BlockPreview key={block.line} block={block} restoring={dialog.restoring} />
                  ))}
                  {dialog.restoring &&
                  dialog.receipt &&
                  !dialog.token &&
                  dialog.files.length > 1 ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void send(scope.repositoryPath, {
                          type: "restore",
                          receipt: dialog.receipt!,
                          exclude: dialog.restorePaths.filter(
                            (path) =>
                              path === file.path ||
                              !dialog.files.some((entry) => entry.path === path),
                          ),
                        })
                      }
                    >
                      <T>Exclude this file and preview again</T>
                    </Button>
                  ) : null}
                </section>
              ))}
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setDialog(undefined)}>
                {dialog.token ? gt`Cancel` : gt`Close`}
              </Button>
              {dialog.token ? (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void send(scope.repositoryPath, { type: "confirm", token: dialog.token! })
                  }
                >
                  {dialog.restoring ? gt`Confirm restore` : gt`Confirm undo`}
                </Button>
              ) : !dialog.restoring &&
                dialog.receipt &&
                dialog.files.some((file) =>
                  file.blocks.some((block) => block.status === "applied"),
                ) ? (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void send(scope.repositoryPath, { type: "restore", receipt: dialog.receipt! })
                  }
                >
                  <T>Restore last changes</T>
                </Button>
              ) : null}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </UndoContext>
  );
}
