import { useBookmarkShelf } from "./MessageBookmarks";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import type { ResolveLinkTargetInput } from "~/browser/browserLinkTarget";
import { useOpenLink } from "~/browser/useOpenLink";
import { resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import {
  captureAssistantTextSelection,
  captureSelectedLinkRange,
  resolveSelectedLinkUrl,
  withCiteClick,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import { isEditableFocused } from "~/lib/editableFocus";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  selectionClipRects,
} from "~/lib/selectionActions";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { AssistantSelectionMenu } from "./AssistantSelectionMenu";
import { usePortalContainer } from "../ui/portal-container";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";

export function AssistantSelectionToolbar({
  viewport,
  isWorking,
  threadRef,
  onCite,
  getShortcutContext,
  onAskInSideChat,
  onOpenLink,
}: {
  viewport: HTMLElement | null;
  isWorking: boolean;
  threadRef: ScopedThreadRef;
  onCite?: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  getShortcutContext?: ((target?: EventTarget | null) => ShortcutMatchContext) | undefined;
  /** Starts a side chat whose unsent draft cites the selection; false keeps the selection. */
  onAskInSideChat?: (citation: AssistantCitation) => boolean;
  onOpenLink?: (url: string, event: ResolveLinkTargetInput["event"]) => void;
}) {
  const shelf = useBookmarkShelf();
  const [selection, setSelection] = useState<{
    citation: AssistantCitation | null;
    linkUrl: string | null;
    placement: Pick<
      Parameters<typeof resolveSelectionToolbarPosition>[0],
      "bounds" | "selection" | "anchorLeft"
    >;
    sourceAnchor: (AssistantCitationSourceAnchor & { range: Range }) | null;
  } | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const citeButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();
  const gt = useGT();
  const messages = useMessages();
  const openLink = useOpenLink(threadRef);
  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const toolbar = toolbarRef.current;
    if (!toolbar || event.isComposing || event.defaultPrevented) return;
    const citeButton = citeButtonRef.current;
    if (citeButton && !citeButton.disabled) {
      const context = getShortcutContext?.(event.target) ?? {
        editableFocus: isEditableFocused(event.target),
      };
      if (
        resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection" &&
        // Screen readers can select reply text while focus stays in the composer.
        (!context.editableFocus ||
          (viewport !== null && captureAssistantTextSelection(viewport, view.getSelection())))
      ) {
        event.preventDefault();
        event.stopPropagation();
        citeButton.click();
        return;
      }
    }
    if (
      backgroundThread ||
      toolbar.contains(event.target as Node) ||
      event.key !== "Tab" ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    const action = toolbar.querySelector<HTMLButtonElement>("button:enabled");
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint; its size follows the actions shown
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    // Set before measuring: a narrow timeline wraps the actions, which changes the height, and
    // an earlier position near the right edge would wrap them sooner.
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the working row can move the selection without a scroll or selectionchange
  useEffect(() => {
    if (!isWorking && toolbarRef.current) actionsRef.current?.selectionChanged();
  }, [isWorking]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = () => {
      const nativeSelection = view.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      const capturedCitation = captured && messageId ? { captured, messageId } : null;
      const capturedLink =
        capturedCitation === null ? captureSelectedLinkRange(viewport, nativeSelection) : null;
      const range = capturedCitation?.captured.range ?? capturedLink?.range ?? null;
      if (range === null) {
        clear();
        return;
      }
      const rect = range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = range.commonAncestorContainer;
      const walker = view.document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = view.document.createRange();
        fragment.selectNodeContents(node);
        if (node === range.startContainer) {
          fragment.setStart(node, range.startOffset);
        }
        if (node === range.endContainer) {
          fragment.setEnd(node, range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips = [viewportRect, ...selectionClipRects(node.parentElement, viewport)];
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      if (capturedCitation) {
        const citation: AssistantCitation = {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(capturedCitation.messageId),
          ...capturedCitation.captured.selector,
        };
        setSelection({
          sourceAnchor: { source: capturedCitation.captured.source, range, viewport },
          citation,
          linkUrl: resolveSelectedLinkUrl(citation.text, range),
          placement: {
            bounds: viewportRect,
            selection: rect,
            // The message's own edge, so every selection in it shows the actions in one column.
            anchorLeft: capturedCitation.captured.source.getBoundingClientRect().left,
          },
        });
        return;
      }
      if (capturedLink) {
        setSelection({
          sourceAnchor: null,
          citation: null,
          linkUrl: capturedLink.url,
          placement: {
            bounds: viewportRect,
            selection: rect,
            anchorLeft: rect.left,
          },
        });
      }
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    // Cite belongs to whichever visible timeline owns the selection; Tab stays foreground-only.
    if (!hiddenThread) view.document.addEventListener("keydown", handleKeyDown, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", handleKeyDown, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [hiddenThread, threadRef, view, viewport]);

  if (!selection) return null;
  const tooLong =
    selection.citation !== null &&
    selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (
      tooLong ||
      !selection.citation ||
      !selection.sourceAnchor ||
      !onCite?.(selection.citation, withCiteClick(selection.sourceAnchor, event))
    ) {
      return false;
    }
    view.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const askInSideChat = () => {
    if (tooLong || !selection.citation || !onAskInSideChat?.(selection.citation)) return;
    view.getSelection()?.removeAllRanges();
    dismiss();
  };
  const openInBrowser = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (!selection.linkUrl) return;
    const url = selection.linkUrl;
    const clickEvent = {
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      button: event.button,
    };
    view.getSelection()?.removeAllRanges();
    dismiss();
    if (onOpenLink) {
      onOpenLink(url, clickEvent);
      return;
    }
    void openLink(url, { event: clickEvent }).catch((cause: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open in browser`,
          description: thrownErrorMessage(cause, messages) ?? gt`An error occurred.`,
        }),
      );
    });
  };
  const canCite = Boolean(onCite && selection.citation && selection.sourceAnchor);
  const canAskInSideChat = Boolean(onAskInSideChat && selection.citation);
  const canOpenInBrowser = Boolean(selection.linkUrl);
  if (!shelf && !canCite && !canAskInSideChat && !canOpenInBrowser) return null;
  return createPortal(
    <AssistantSelectionMenu
      ref={toolbarRef}
      citeButtonRef={citeButtonRef}
      tooLong={tooLong}
      onBookmark={
        shelf && selection.citation
          ? () => {
              const source = selection.citation;
              if (!source) return;
              const root = selection.sourceAnchor?.source;
              const node = selection.sourceAnchor?.range.commonAncestorContainer;
              const block = (
                node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement
              )?.closest("pre,p");
              const kind = block?.tagName === "PRE" ? "code" : "paragraph";
              const index =
                root && block
                  ? Array.from(root.querySelectorAll(kind === "code" ? "pre" : "p")).findIndex(
                      (item) => item === block,
                    ) + 1
                  : 0;
              void shelf.prepare(
                { threadId: source.threadId, messageId: source.messageId },
                source.text,
                index ? { kind, index } : undefined,
              );
              dismiss();
            }
          : undefined
      }
      onCite={canCite ? cite : undefined}
      onAskInSideChat={canAskInSideChat ? askInSideChat : undefined}
      onOpenInBrowser={canOpenInBrowser ? openInBrowser : undefined}
      dismiss={dismiss}
    />,
    portalContainer ?? document.body,
  );
}
