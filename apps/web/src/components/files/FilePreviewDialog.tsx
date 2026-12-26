import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EditorId,
  ProjectId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T } from "gt-react";
import { PanelRightIcon } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, Suspense, useState } from "react";

import type { DraftId } from "../../composerDraftStore";
import { getClientSettings } from "../../hooks/useSettings";
import { resolveShortcutCommand } from "../../keybindings";
import { lazyPanel } from "../../lib/lazyPanel";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { FILE_PREVIEW_DIALOG_ID } from "../../lib/previewFocus";
import { isMacPlatform } from "../../lib/utils";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import {
  closeThreadOverlay,
  makeThreadOverlayAtom,
  useThreadOverlay,
} from "../chat/ChatOverlayHosts";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { FileLinkOpenerContext } from "./fileLinkOpener";

const FilePreviewPanel = lazyPanel(() => import("./FilePreviewPanel"));

const filePreviewDialogAtom = makeThreadOverlayAtom<{
  readonly relativePath: string;
  readonly line: number | undefined;
  readonly revealRequestId: number;
  readonly sourceThreadRef?: ScopedThreadRef;
}>("file-preview-dialog");

let revealRequestId = 0;

interface Opener {
  readonly element: HTMLElement | null;
  readonly focusVisible: boolean;
}

function readOpener(doc: Document): Opener {
  const element = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  let focusVisible = false;
  try {
    focusVisible = element?.matches(":focus-visible") ?? false;
  } catch {
    focusVisible = false;
  }
  return { element, focusVisible };
}

/** Restores the link's focus ring only when it had one before a keyboard open. */
function refocusOpener({ element, focusVisible }: Opener): false {
  if (element?.isConnected) {
    element.focus({ preventScroll: true, ...(focusVisible ? { focusVisible: true } : {}) });
  }
  return false;
}

/** Focus starts on the header, and only a key press opens the code's search, so pass it on. */
function passFindToCode(
  { target, currentTarget, nativeEvent }: ReactKeyboardEvent<HTMLElement>,
  keybindings: ResolvedKeybindingsConfig,
) {
  const viewer = currentTarget.querySelector("diffs-container");
  const code = viewer?.shadowRoot?.querySelector("[data-content]");
  if (!code || !isElementOfAnyWindow(target) || !currentTarget.contains(target)) return;
  if (viewer?.contains(target) || nativeEvent.defaultPrevented) return;
  const context = { previewFocus: true };
  if (resolveShortcutCommand(nativeEvent, keybindings, { context }) !== "preview.find") return;
  // The code answers only its own Find key. The marker keeps app shortcuts on that key from it.
  const mod = isMacPlatform(navigator.platform) ? "metaKey" : "ctrlKey";
  const find = { key: "f", [mod]: true, cancelable: true, composed: true };
  viewer?.setAttribute("data-keybinding-capture", "");
  if (!code.dispatchEvent(new KeyboardEvent("keydown", find))) nativeEvent.preventDefault();
  viewer?.removeAttribute("data-keybinding-capture");
}

/** Opens a file link where the user chose: in a dialog over the chat, or in the side panel. */
export function openFileLinkFromChat(
  threadRef: ScopedThreadRef,
  relativePath: string,
  line: number | undefined,
  explicitSourceThreadRef?: ScopedThreadRef,
): void {
  const hostRef = rightPanelHostRef(threadRef);
  const sourceThreadRef =
    explicitSourceThreadRef !== undefined &&
    scopedThreadKey(explicitSourceThreadRef) !== scopedThreadKey(hostRef)
      ? explicitSourceThreadRef
      : threadRef.environmentId !== hostRef.environmentId
        ? threadRef
        : undefined;
  if (getClientSettings().fileLinkOpenTarget === "panel") {
    useRightPanelStore.getState().openFile(threadRef, relativePath, line, "kept", sourceThreadRef);
    return;
  }
  useRightPanelStore.getState().markUserAction(threadRef);
  appAtomRegistry.set(filePreviewDialogAtom, {
    threadKey: scopedThreadKey(hostRef),
    value: {
      relativePath,
      line,
      revealRequestId: ++revealRequestId,
      ...(sourceThreadRef === undefined ? {} : { sourceThreadRef }),
    },
  });
}

function settleDialogFileReveal(
  threadKey: string,
  relativePath: string,
  revealRequestId: number,
): void {
  const entry = appAtomRegistry.get(filePreviewDialogAtom);
  if (
    entry === null ||
    entry.threadKey !== threadKey ||
    entry.value.relativePath !== relativePath ||
    entry.value.line === undefined ||
    entry.value.revealRequestId !== revealRequestId
  ) {
    return;
  }
  appAtomRegistry.set(filePreviewDialogAtom, {
    threadKey: entry.threadKey,
    value: { ...entry.value, line: undefined },
  });
}

// Anything opened in the side panel dismisses the dialog so the two never fight for attention.
useRightPanelStore.subscribe((state, previous) => {
  const entry = appAtomRegistry.get(filePreviewDialogAtom);
  if (entry === null) return;
  const { threadKey } = entry;
  const changed = (
    field: "byThreadKey" | "userActionRevisionByThreadKey" | "closeRevisionByThreadKey",
  ) => state[field][threadKey] !== previous[field][threadKey];
  if (
    state.byThreadKey[threadKey]?.isOpen &&
    changed("byThreadKey") &&
    changed("userActionRevisionByThreadKey") &&
    !changed("closeRevisionByThreadKey")
  ) {
    closeThreadOverlay(filePreviewDialogAtom);
  }
});

export function FilePreviewDialogHost(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly projectName: string | null;
  readonly projectId: ProjectId | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly workspaceMutationId: string | null;
}) {
  const { threadRef, workspaceRoot, projectName } = props;
  const threadKey = scopedThreadKey(threadRef);
  const file = useThreadOverlay(filePreviewDialogAtom, threadKey);
  const externalSourceRef =
    file?.sourceThreadRef !== undefined && scopedThreadKey(file.sourceThreadRef) !== threadKey
      ? file.sourceThreadRef
      : null;
  const externalSourceShell = useQuietThreadShell(externalSourceRef);
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const externalProject = externalSourceRef
    ? projects.find(
        (entry) =>
          entry.environmentId === externalSourceRef.environmentId &&
          entry.id === externalSourceShell?.projectId,
      )
    : undefined;
  const effectiveThreadRef = externalSourceRef ?? threadRef;
  const effectiveWorkspaceRoot = externalSourceRef
    ? (externalSourceShell?.worktreePath ??
      externalSourceShell?.projectWorkspaceRoot ??
      externalProject?.workspaceRoot)
    : workspaceRoot;
  const effectiveProjectName = externalSourceRef ? (externalProject?.title ?? null) : projectName;
  const effectiveProjectId = externalSourceRef ? externalProject?.id : props.projectId;
  const effectiveAvailableEditors = externalSourceRef
    ? (serverConfigs.get(externalSourceRef.environmentId)?.availableEditors ?? [])
    : props.availableEditors;
  const open =
    file !== null && effectiveWorkspaceRoot !== undefined && effectiveProjectName !== null;
  const doc = useOwnerWindow().document;
  const [opener, setOpener] = useState(() => readOpener(doc));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpener(readOpener(doc));
  }
  const openPanelFile = (relativePath: string, line?: number) => {
    useRightPanelStore
      .getState()
      .openFile(threadRef, relativePath, line, "kept", externalSourceRef ?? undefined);
  };
  const openDialogFileLink = (
    targetRef: ScopedThreadRef,
    relativePath: string,
    line: number | undefined,
    sourceThreadRef?: ScopedThreadRef,
  ) =>
    openFileLinkFromChat(
      externalSourceRef ? threadRef : targetRef,
      relativePath,
      line,
      sourceThreadRef ?? externalSourceRef ?? undefined,
    );
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen) return;
        // An Escape used in the code's search box closed the search. The code text marks every
        // Escape as used, even with nothing to close, so that alone must not keep the file open.
        const [source = null] = eventDetails.event.composedPath();
        const inSearch = isElementOfAnyWindow(source) && source.closest("[data-search-panel]");
        if (eventDetails.reason === "escape-key" && eventDetails.event.defaultPrevented && inSearch)
          return eventDetails.cancel();
        // A link clicked in the dialog may still be looking up its file; it must not reopen this.
        useRightPanelStore.getState().markUserAction(threadRef);
        closeThreadOverlay(filePreviewDialogAtom);
      }}
    >
      <DialogPopup
        id={open ? FILE_PREVIEW_DIALOG_ID : undefined}
        onKeyDown={(event) => passFindToCode(event, props.keybindings)}
        className="h-[min(85dvh,56rem)] max-w-5xl overflow-hidden"
        closeButtonSize="icon-xs"
        finalFocus={() => refocusOpener(opener)}
      >
        {open ? (
          <>
            <DialogTitle className="sr-only" dir="ltr">
              {file.relativePath}
            </DialogTitle>
            <div className="flex shrink-0 justify-end py-2 pe-10">
              <Button
                variant="ghost"
                size="xs"
                onClick={() => openPanelFile(file.relativePath, file.line)}
              >
                <PanelRightIcon />
                <T>Open in panel</T>
              </Button>
            </div>
            <FileLinkOpenerContext value={openDialogFileLink}>
              <Suspense fallback={null}>
                <FilePreviewPanel
                  dialog
                  environmentId={effectiveThreadRef.environmentId}
                  cwd={effectiveWorkspaceRoot}
                  projectName={effectiveProjectName}
                  projectId={effectiveProjectId}
                  threadRef={effectiveThreadRef}
                  composerDraftTarget={externalSourceRef ?? props.composerDraftTarget}
                  keybindings={props.keybindings}
                  availableEditors={effectiveAvailableEditors}
                  openInShortcutEnabled
                  relativePath={file.relativePath}
                  revealLine={file.line ?? null}
                  revealRequestId={file.revealRequestId}
                  onSettleReveal={(relativePath, revealRequestId) =>
                    settleDialogFileReveal(threadKey, relativePath, revealRequestId)
                  }
                  onOpenFile={(path) =>
                    openFileLinkFromChat(threadRef, path, undefined, externalSourceRef ?? undefined)
                  }
                  onNavigateFolder={(path) => openPanelFile(path || ".")}
                  folderTrail={undefined}
                  onPendingChange={props.onPendingChange}
                  selectedFilePending={props.pendingSurfaceIds.has(
                    externalSourceRef
                      ? `file:${encodeURIComponent(scopedThreadKey(externalSourceRef))}:${file.relativePath}`
                      : `file:${file.relativePath}`,
                  )}
                  workspaceMutationId={externalSourceRef ? null : props.workspaceMutationId}
                />
              </Suspense>
            </FileLinkOpenerContext>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
