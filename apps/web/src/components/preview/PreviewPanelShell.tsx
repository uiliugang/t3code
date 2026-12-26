import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PanelRightIcon } from "lucide-react";
import {
  type CSSProperties,
  type FocusEvent,
  type MouseEventHandler,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type PreviewPanelInlineSize,
  usePreviewPanelInlineSize,
} from "~/hooks/usePreviewPanelInlineSize";
import { RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth";
import { canReturnFocusTo, workspaceAreaProps } from "../../lib/workspaceFocus";
import { cn } from "~/lib/utils";
import {
  threadContextDropTargetProps,
  useThreadContextDragGhost,
  useThreadContextDrop,
} from "../chat/threadContextDrag";
import type { ThreadContextDropRef } from "../chat/threadContextDrop.logic";

import { RightPanelResizeHandle } from "./RightPanelResizeHandle";

export type PreviewPanelMode = "inline" | "sheet" | "sidebar" | "embedded";

export interface PreviewPanelThreadDropTarget {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly onDrop: (refs: ReadonlyArray<ThreadContextDropRef>) => void;
}

interface PreviewPanelShellProps {
  workspaceArea?: boolean;
  workspaceFocusKey?: string;
  workspaceLabel?: string;
  mode: PreviewPanelMode;
  maximized?: boolean;
  inlineSize?: PreviewPanelInlineSize;
  open?: boolean;
  /** Resolve the return target after unmount, when controls hidden by the panel are visible again. */
  restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null;
  /** Use a distinct key per surface to keep remembered widths independent. */
  widthStorageKey?: string;
  defaultWidth?: number;
  /** Allows dropping sidebar threads onto an open inline panel to open them as peer tabs. */
  threadDropTarget?: PreviewPanelThreadDropTarget | undefined;
  onMouseDown?: MouseEventHandler<HTMLDivElement>;
  onMouseUp?: MouseEventHandler<HTMLDivElement>;
  children: ReactNode;
}

export function PreviewPanelShell(props: PreviewPanelShellProps) {
  if (props.inlineSize) {
    return <PreviewPanelShellFrame {...props} inlineSize={props.inlineSize} />;
  }

  return <ResizablePreviewPanelShell {...props} />;
}

function ResizablePreviewPanelShell(props: PreviewPanelShellProps) {
  const inlineSize = usePreviewPanelInlineSize({
    enabled: props.mode === "inline" && !props.maximized,
    widthStorageKey: props.widthStorageKey,
    defaultWidth: props.defaultWidth,
  });
  return <PreviewPanelShellFrame {...props} inlineSize={inlineSize} />;
}

// Prefers the element focus entered the panel from, falling back to the panel toggle.
function returnFocus(host: HTMLElement, origin: HTMLElement | null) {
  const { ownerDocument } = host;
  // focus() is a no-op on a disabled origin, so activeElement says whether it took.
  if (origin?.isConnected && !host.contains(origin) && canReturnFocusTo(origin)) {
    origin.focus({ preventScroll: true });
    if (ownerDocument.activeElement === origin) return true;
  }
  const toggle = ownerDocument.querySelector<HTMLButtonElement>("[data-right-panel-toggle]");
  toggle?.focus();
  return toggle !== null && ownerDocument.activeElement === toggle;
}

// A pointer press on the toggle takes focus from the panel before its click closes it, and
// unmounting the panel moves the toggle, which drops that focus to the body.
function holdsPanelFocus(host: HTMLElement, pressedToggle: HTMLElement | null) {
  const { activeElement, body } = host.ownerDocument;
  return (
    host.contains(activeElement) ||
    (pressedToggle !== null && (activeElement === pressedToggle || activeElement === body))
  );
}

function PreviewPanelShellFrame(
  props: PreviewPanelShellProps & { inlineSize: PreviewPanelInlineSize },
) {
  const gt = useGT();
  const resizeLabel = gt`Resize panel`;
  const panelArea = workspaceAreaProps("panel", 4, props.workspaceLabel ?? gt`Workspace panel`);
  const isInline = props.mode === "inline";
  const collapsible = isInline && props.open !== undefined;
  const restoreFocusOnUnmount = props.restoreFocusOnUnmount ?? collapsible;
  const open = props.open ?? true;
  const maximized = props.maximized ?? false;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const returnedFocus = useRef(false);
  const focusOrigin = useRef<HTMLElement | null>(null);
  const lastBlurred = useRef<EventTarget | null>(null);
  const pressedToggle = useRef<HTMLElement | null>(null);
  const threadDropTarget = props.threadDropTarget;
  const threadDropEnabled = isInline && open && threadDropTarget !== undefined;
  useThreadContextDrop(
    hostRef,
    threadDropTarget?.environmentId ?? ("" as EnvironmentId),
    threadDropEnabled ? threadDropTarget.targetKey : "",
    (refs, isActive) => {
      if (!threadDropEnabled || !isActive()) return;
      threadDropTarget.onDrop(refs);
    },
  );
  const { width, minWidth, maxWidth, setWidth, handlers, observeRow, resetWidth } =
    props.inlineSize;
  // Width animates only for an open or close. Any other width change disables
  // the transition in the same commit that changes the width, so the browser
  // never starts one; the next open or close re-enables it in its own commit,
  // so nothing waits for a paint.
  const [widthTransition, setWidthTransition] = useState(() => ({
    open,
    width,
    maximized,
    enabled: true,
  }));
  if (
    widthTransition.open !== open ||
    widthTransition.width !== width ||
    widthTransition.maximized !== maximized
  ) {
    setWidthTransition({
      open,
      width,
      maximized,
      enabled: widthTransition.open !== open,
    });
  }
  const suppressWidthTransition = collapsible && !widthTransition.enabled;
  const attachHost = (host: HTMLDivElement) => {
    hostRef.current = host;
    const stopObservingRow = observeRow(host);
    return () => {
      hostRef.current = null;
      stopObservingRow();
    };
  };
  // React focus events, unlike a listener added in attachHost, also see content that focuses
  // itself while mounting (a terminal does, from a ref that attaches before the host's).
  // Focus moving within the panel, portalled menus included, first blurs an element of it.
  const rememberFocusOrigin = (event: FocusEvent<HTMLDivElement>) => {
    const from = event.relatedTarget;
    if (from === null || from === lastBlurred.current) return;
    focusOrigin.current = from instanceof HTMLElement ? from : null;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- on unmount, returns DOM focus to where it came from if removal dropped it on the body
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !restoreFocusOnUnmount) return;
    return () => {
      const heldFocus = holdsPanelFocus(host, pressedToggle.current);
      if (!heldFocus && !returnedFocus.current) return;
      const toggle = heldFocus ? pressedToggle.current : null;
      const origin = focusOrigin.current;
      // Unmount moves the toggle; restore focus at its committed location if removal sent focus to body.
      queueMicrotask(() => {
        const active = host.ownerDocument.activeElement;
        if (active === host.ownerDocument.body || (toggle !== null && active === toggle)) {
          returnFocus(
            host,
            typeof restoreFocusOnUnmount === "function" ? restoreFocusOnUnmount(origin) : origin,
          );
        }
      });
    };
  }, [restoreFocusOnUnmount, hostRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus out of the host and sets inert on it before a collapse paints
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const collapsed = collapsible && !open;
    if (!collapsed) returnedFocus.current = false;
    // Move focus before making its current owner inert, while the toggle is reachable.
    if (collapsed && holdsPanelFocus(host, pressedToggle.current)) {
      returnedFocus.current = returnFocus(host, focusOrigin.current);
    }
    // An origin and a press belong to one open; the next one records its own.
    if (collapsed) {
      focusOrigin.current = null;
      pressedToggle.current = null;
    }
    host.toggleAttribute("inert", collapsed);
  }, [collapsible, open, hostRef]);
  return (
    <div
      ref={attachHost}
      onFocus={rememberFocusOrigin}
      onBlur={(event) => {
        lastBlurred.current = event.target;
        const to = event.relatedTarget;
        // :active is set by the press itself, so keyboard focus on the toggle keeps it.
        pressedToggle.current =
          to instanceof HTMLElement && to.matches("[data-right-panel-toggle]:active") ? to : null;
      }}
      {...(props.workspaceArea ? panelArea : {})}
      {...(threadDropEnabled ? threadContextDropTargetProps() : {})}
      data-workspace-focus-key={props.workspaceFocusKey}
      data-workspace-unavailable={collapsible && !open ? "true" : undefined}
      onMouseDown={props.onMouseDown}
      onMouseUp={props.onMouseUp}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 max-w-full flex-col self-stretch bg-background dark:bg-card/60",
        isInline
          ? maximized
            ? // Maximizing meets the sidebar border or window edge; omit the duplicate border.
              "flex-1"
            : "shrink-0 border-l border-border"
          : "w-full",
        threadDropEnabled &&
          "data-[thread-context-over=true]:border-l-primary/70 data-[thread-context-over=true]:after:pointer-events-none data-[thread-context-over=true]:after:absolute data-[thread-context-over=true]:after:inset-0 data-[thread-context-over=true]:after:z-30 data-[thread-context-over=true]:after:content-[''] data-[thread-context-over=true]:after:ring-1 data-[thread-context-over=true]:after:ring-inset data-[thread-context-over=true]:after:ring-primary/70",
        collapsible &&
          "[[data-panel-animations=true]_&]:transition-[width] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-out",
        collapsible && open && "[[data-panel-animations=true]_&]:starting:w-0!",
        collapsible && !open && "pointer-events-none",
      )}
      style={
        isInline
          ? ({
              [RESIZABLE_WIDTH_PROPERTY]: `${width}px`,
              width: maximized
                ? "100%"
                : collapsible && !open
                  ? "0px"
                  : `var(${RESIZABLE_WIDTH_PROPERTY})`,
              transitionDuration: suppressWidthTransition ? "0ms" : undefined,
            } as CSSProperties)
          : undefined
      }
      data-preview-panel-mode={props.mode}
      data-preview-panel-maximized={maximized ? "true" : "false"}
    >
      {isInline && !maximized ? (
        <RightPanelResizeHandle
          handlers={handlers}
          label={resizeLabel}
          tabIndex={0}
          aria-valuenow={width}
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          onDoubleClick={resetWidth}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const step = event.shiftKey ? 48 : 24;
            let nextWidth: number;
            switch (event.key) {
              case "ArrowLeft":
                nextWidth = width + step;
                break;
              case "ArrowRight":
                nextWidth = width - step;
                break;
              case "Home":
                nextWidth = minWidth;
                break;
              case "End":
                nextWidth = maxWidth;
                break;
              default:
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            setWidth(nextWidth);
          }}
        />
      ) : null}
      {/* Content stays pinned to the right edge, so closing uncovers the chat
          instead of sliding the tab bar under the title bar controls. The width
          is passed through explicitly because the property does not inherit. */}
      <div
        className={cn(
          "h-full min-h-0 w-full",
          collapsible && "overflow-clip",
          collapsible && !maximized && "flex justify-end [--resizable-width:inherit]",
        )}
      >
        <div
          className={cn(
            "flex h-full min-h-0 min-w-0 flex-col",
            collapsible && !maximized && "shrink-0 [--resizable-width:inherit]",
          )}
          style={
            collapsible && !maximized
              ? { width: `calc(var(${RESIZABLE_WIDTH_PROPERTY}) - 1px)` }
              : undefined
          }
        >
          {props.children}
        </div>
      </div>
    </div>
  );
}

function ClosedRightPanelThreadDropZoneTarget(props: {
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly onDrop: (refs: ReadonlyArray<ThreadContextDropRef>) => void;
}) {
  const gt = useGT();
  const zoneRef = useRef<HTMLDivElement | null>(null);

  useThreadContextDrop(zoneRef, props.environmentId, props.targetKey, (refs, isActive) => {
    if (!isActive()) return;
    props.onDrop(refs);
  });

  return (
    <div
      ref={zoneRef}
      {...threadContextDropTargetProps()}
      data-testid="closed-right-panel-drop-zone"
      aria-hidden
      className="group pointer-events-auto absolute top-11 right-0 bottom-0 z-50 flex w-32 p-3"
    >
      <div className="relative flex size-full flex-col items-center justify-center gap-2 overflow-hidden rounded-xl border border-dashed border-border bg-background/95 px-3 text-center text-muted-foreground shadow-sm transition-colors group-data-[thread-context-over=true]:border-solid group-data-[thread-context-over=true]:border-primary group-data-[thread-context-over=true]:text-primary">
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-primary/10 opacity-0 transition-opacity group-data-[thread-context-over=true]:opacity-100"
        />
        <PanelRightIcon className="relative size-4 shrink-0" />
        <span className="relative text-xs leading-tight font-medium">{gt`Drop to split`}</span>
      </div>
    </div>
  );
}

/**
 * Right-edge drop strip that appears only while a sidebar thread is dragged and the inline right
 * panel is closed, letting users drop a thread to open it side-by-side in one gesture.
 */
export function ClosedRightPanelThreadDropZone(props: {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly targetKey: string;
  readonly onDrop: (refs: ReadonlyArray<ThreadContextDropRef>) => void;
}) {
  const dragGhost = useThreadContextDragGhost();
  if (!props.enabled || dragGhost === null) return null;
  return (
    <ClosedRightPanelThreadDropZoneTarget
      environmentId={props.environmentId}
      targetKey={props.targetKey}
      onDrop={props.onDrop}
    />
  );
}
