import { part, plural, T, useGT } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  Maximize2Icon,
  Minimize2Icon,
  UnfoldHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type ComponentProps } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import {
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
} from "../../markdown-clipboard";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useChatCanvas } from "./ChatCanvasContext";
import { reportMarkdownActionFailure, type TableCopyFormat } from "./markdownActionFailure";

type TableTextFormat = Exclude<TableCopyFormat, "png">;

const INLINE_EXPAND_MIN_GAIN_PX = 96;
const WRAPPED_CELL_HEIGHT_PX = 44;

const TABLE_COPY_SERIALIZERS: Record<TableTextFormat, (table: Element) => string> = {
  markdown: serializeTableElementToMarkdown,
  csv: serializeTableElementToCsv,
  html: serializeTableElementToHtml,
};

// Loaded on first use; the clipboard write still starts inside the click.
const renderTablePng = (table: HTMLTableElement) =>
  import("./tablePng").then((module) => module.renderTablePng(table));

function TableCopyMenu({
  getTable,
  onOpenFullView,
}: {
  getTable: () => HTMLTableElement | null;
  onOpenFullView?: (() => void) | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const {
    copyToClipboard,
    copyPngToClipboard,
    isCopied: copied,
  } = useCopyToClipboard<TableCopyFormat>({
    timeout: 1200,
    onError: (cause, format) =>
      reportMarkdownActionFailure({ operation: "copy-table", format }, cause),
  });
  const copyLabel = copied ? t("Copied") : t("Copy table");
  // Insecure origins (plain http over a LAN or tailnet) have no async clipboard for images.
  const canCopyPng =
    typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";

  const handleCopy = (format: TableTextFormat) => {
    const table = getTable();
    if (!table) return;
    const text = TABLE_COPY_SERIALIZERS[format](table);
    // Plain-text targets get the markup; rich targets (mail, docs, wikis) paste a real table.
    copyToClipboard(
      text,
      format,
      format === "html" ? { "text/html": `<meta charset="utf-8">${text}` } : undefined,
      { requireHtml: format === "html" },
    );
  };

  const handleCopyPng = () => {
    const table = getTable();
    if (!table) return;
    copyPngToClipboard(() => renderTablePng(table), "png");
  };

  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button type="button" variant="ghost-muted" size="icon-xs" aria-label={copyLabel} />
            }
          />
        }
        label={copyLabel}
      >
        {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
      </SharedTooltipTrigger>
      <MenuPopup align="end">
        <MenuItem onClick={() => handleCopy("markdown")}>{t("Copy as Markdown")}</MenuItem>
        <MenuItem onClick={() => handleCopy("csv")}>{t("Copy as CSV")}</MenuItem>
        <MenuItem onClick={() => handleCopy("html")}>
          <T>Copy as HTML</T>
        </MenuItem>
        {canCopyPng ? (
          <MenuItem onClick={handleCopyPng}>
            <T>Copy as PNG</T>
          </MenuItem>
        ) : null}
        {onOpenFullView ? (
          <>
            <MenuSeparator />
            <MenuItem onClick={onOpenFullView}>{gt`Open in full view`}</MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function MarkdownTable({ children, ...props }: ComponentProps<"table">) {
  const gt = useGT();
  const canvas = useChatCanvas();
  const autoExpandTables = useClientSettings((settings) => settings.autoExpandTables);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const dialogTableRef = useRef<HTMLTableElement | null>(null);
  const [inlineHostEligible, setInlineHostEligible] = useState(false);
  const [isWideTable, setIsWideTable] = useState(false);
  const [tableSize, setTableSize] = useState<{ rows: number; columns: number } | null>(null);
  const [inlineOverride, setInlineOverride] = useState<boolean | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const canExpandInline =
    inlineHostEligible &&
    canvas !== null &&
    canvas.layout.wideTable.width - canvas.layout.chat.width >= INLINE_EXPAND_MIN_GAIN_PX;
  const inlineExpanded = canExpandInline && (inlineOverride ?? (autoExpandTables && isWideTable));

  const observeContainer = (container: HTMLDivElement | null) => {
    containerRef.current = container;
    if (!container) return;
    setInlineHostEligible(
      container.closest("[data-wide-table-host]") !== null &&
        container.closest("li, blockquote, details, .chat-markdown-codeblock") === null,
    );
    const measureTable = () => {
      const table = container.querySelector("table");
      const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (!table || !viewport) return;
      const headerCells = table.querySelectorAll("thead tr:first-child > *");
      const firstRowCells =
        headerCells.length > 0 ? headerCells : table.querySelectorAll("tr:first-child > *");
      const columns = firstRowCells.length;
      const bodyRows = table.querySelectorAll("tbody tr");
      const rows =
        bodyRows.length > 0
          ? bodyRows.length
          : Math.max(0, table.querySelectorAll("tr").length - 1);
      if (columns > 0) {
        setTableSize((previous) =>
          previous?.rows === rows && previous?.columns === columns ? previous : { rows, columns },
        );
      }
      if (columns >= 4) {
        setIsWideTable(true);
        return;
      }
      // Only probe overflow and wrapping while collapsed so expanding cannot flip it back.
      if (container.dataset.markdownTableExpanded === "inline") return;
      const overflowsHorizontally = viewport.scrollWidth > viewport.clientWidth + 2;
      const hasWrappedCells =
        columns >= 3 &&
        Array.from(table.querySelectorAll<HTMLElement>("th, td")).some(
          (cell) => cell.offsetHeight > WRAPPED_CELL_HEIGHT_PX,
        );
      if (overflowsHorizontally || hasWrappedCells) {
        setIsWideTable(true);
      }
    };
    measureTable();
    const observed: Element[] = [container];
    const table = container.querySelector("table");
    const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (table) observed.push(table);
    if (viewport) observed.push(viewport);
    return observeResize(observed, measureTable);
  };

  const expandLabel = inlineExpanded ? gt`Collapse table` : gt`Expand table`;
  const autoExpandLabel = autoExpandTables
    ? gt`Disable auto-expand wide tables`
    : gt`Auto-expand wide tables`;
  const closeLabel = gt({ context: "button, closes the dialog" })`Close`;
  const dialogTitle = gt({ context: "expanded markdown table dialog title" })`Table`;
  const dimensionsLabel = tableSize
    ? gt`${plural(
        { rows: tableSize.rows },
        {
          one: part`${{ rows: tableSize.rows }} row`,
          other: part`${{ rows: tableSize.rows }} rows`,
        },
      )} · ${plural(
        { columns: tableSize.columns },
        {
          one: part`${{ columns: tableSize.columns }} column`,
          other: part`${{ columns: tableSize.columns }} columns`,
        },
      )}`
    : null;

  const handleToggleAutoExpand = () => {
    setInlineOverride(null);
    void updateClientSettings({ autoExpandTables: !autoExpandTables });
  };

  const handleExpandToggle = () => {
    if (canExpandInline) {
      setInlineOverride(!inlineExpanded);
      return;
    }
    setDialogOpen(true);
  };

  return (
    <>
      <div
        ref={observeContainer}
        data-markdown-table-expanded={inlineExpanded ? "inline" : undefined}
        className={cn(
          "chat-markdown-table-container group/markdown-table relative overflow-clip rounded-lg border border-border/55",
          inlineExpanded && "bg-background shadow-xs",
        )}
      >
        <div
          data-thread-find-ignore=""
          className="pointer-events-none sticky top-0 z-10 flex h-0 items-start justify-end pe-1.5 select-none in-[.messages-timeline-scroll.topbar-scroll-fade]:top-(--workspace-titlebar-scroll-fade-height)"
        >
          <div
            role="toolbar"
            aria-label={gt`Table actions`}
            className="chat-markdown-table-toolbar pointer-events-auto mt-1.5 inline-flex items-center gap-0.5 rounded-md p-0.5"
          >
            {canExpandInline ? (
              <SharedTooltipTrigger
                label={autoExpandLabel}
                render={
                  <Button
                    type="button"
                    variant={autoExpandTables ? "outline" : "ghost-muted"}
                    size="icon-xs"
                    aria-pressed={autoExpandTables}
                    aria-label={autoExpandLabel}
                    onClick={handleToggleAutoExpand}
                  />
                }
              >
                <UnfoldHorizontalIcon
                  className={cn("size-3", autoExpandTables && "text-primary")}
                />
              </SharedTooltipTrigger>
            ) : null}
            <SharedTooltipTrigger
              label={expandLabel}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-expanded={canExpandInline ? inlineExpanded : dialogOpen}
                  aria-label={expandLabel}
                  onClick={handleExpandToggle}
                />
              }
            >
              {inlineExpanded ? (
                <Minimize2Icon className="size-3" />
              ) : (
                <Maximize2Icon className="size-3" />
              )}
            </SharedTooltipTrigger>
            <TableCopyMenu
              getTable={() => containerRef.current?.querySelector("table") ?? null}
              onOpenFullView={canExpandInline ? () => setDialogOpen(true) : undefined}
            />
          </div>
        </div>
        <ScrollArea
          radius="none"
          chainVerticalScroll
          scrollFade="horizontal"
          className="w-full max-w-full"
        >
          <table
            {...props}
            className={cn(
              "[&_thead_th]:bg-muted/45 [&_tr>:first-child]:ps-3! [&_tbody_tr>:last-child]:pe-3! [&_tbody_tr:last-child>td]:border-b-0!",
              canExpandInline
                ? "[&_thead_tr>:last-child]:pe-24!"
                : "[&_thead_tr>:last-child]:pe-18!",
              props.className,
            )}
          >
            {children}
          </table>
        </ScrollArea>
      </div>
      {dialogOpen ? (
        <Dialog open onOpenChange={setDialogOpen}>
          <DialogPopup
            showCloseButton={false}
            bottomStickOnMobile={false}
            className="max-h-[86vh] w-[min(94vw,1440px)] max-w-none overflow-hidden"
          >
            <div className="flex items-center justify-between gap-3 border-b border-border/60 px-4 py-3 select-none">
              <div className="flex min-w-0 items-baseline gap-2">
                <DialogTitle>{dialogTitle}</DialogTitle>
                {dimensionsLabel ? (
                  <span className="truncate text-xs text-muted-foreground tabular-nums">
                    {dimensionsLabel}
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <TableCopyMenu getTable={() => dialogTableRef.current} />
                <SharedTooltipTrigger
                  label={closeLabel}
                  render={
                    <DialogClose
                      render={
                        <Button
                          type="button"
                          variant="ghost-muted"
                          size="icon-xs"
                          aria-label={closeLabel}
                        />
                      }
                    />
                  }
                >
                  <XIcon className="size-3.5" />
                </SharedTooltipTrigger>
              </div>
            </div>
            <ScrollArea scrollFade className="min-h-0 flex-1">
              <div className="chat-markdown chat-markdown-table-dialog p-4">
                <table
                  ref={dialogTableRef}
                  {...props}
                  className={cn(
                    "[&_tr>:first-child]:ps-3! [&_tr>:last-child]:pe-3! [&_tbody_tr:last-child>td]:border-b-0!",
                    props.className,
                  )}
                >
                  {children}
                </table>
              </div>
            </ScrollArea>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
