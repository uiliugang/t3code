import { MobileBookmarkSelection } from "./MobileBookmarkSelection";
import { use as useBookmarkContext } from "react";
import { useUiTranslation } from "../lib/useUiTranslation";
import { decodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  markdownReferenceDefinitions,
  resolveNativeMarkdownSegments,
  splitNativeMarkdownImages,
  withReferenceDefinitions,
  type ResolvedNativeMarkdownSegment,
} from "../lib/markdownDocument";
import { cn } from "../lib/cn";
import { nativeMarkdown } from "../lib/nativeMarkdownStream";
import { useGT } from "gt-react-native";
import {
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text as RNText,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import {
  EnrichedMarkdownText,
  type AccessibilityLabels,
  type HighlightLayoutEvent,
  type MarkdownCodeBlock,
  type MarkdownImageBlock,
  type MarkdownImageOccurrence,
  type MarkdownImageSource,
  type MarkdownLinkOccurrence,
  type MarkdownRenderers,
  type MarkdownStyle,
  type RenderedTextBlock,
  type RenderedTextChangeEvent,
  type SelectionCopyEvent,
  type TaskListItemPressEvent,
  type TextContextMenuItem,
  type TextHighlight,
  type TextSelectionMenuConfig,
} from "react-native-enriched-markdown";
import { codeFenceRenderer } from "./codeBlockMarkdown";
import { HighlightedCodeBlock } from "./HighlightedCodeBlock";
import { MermaidCodeBlock } from "./MermaidCodeBlock";
import type {
  MarkdownFileContextMenu,
  SelectableMarkdownTextProps,
} from "./SelectableMarkdownText.types";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { Menu } from "../components/ui/Menu";
import { markdownWithWholeDisplayMath } from "@t3tools/shared/markdownDisplayMath";
import { Button } from "../components/ui/Button";
import { useEnrichedLinkVariants } from "./useEnrichedLinkVariants";
import { useRetryingImageSource } from "./useRetryingImageSource";
import * as Dialog from "../components/ui/Dialog";
import {
  attachComposerContextClipboard,
  writeComposerContextClipboard,
  writePlainClipboardText,
} from "../lib/composerContextClipboard";
import { notifyClipboardWriteStart } from "../lib/clipboardWriteObserver";
import { writeCopiedSelectionComposerContext } from "./selectionCopyComposerContext";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import type { HighlightScheme } from "../lib/highlights";
import {
  enrichedTextLinkRegex,
  enrichedModelDetails,
  enrichedModelReference,
  enrichedLinkVariantPattern,
  parseLeadingSlashSkillHref,
  restoreLeadingSlashSkillLinks,
  rewriteLeadingSlashSkillForMarkdown,
} from "../lib/enrichedLinkPresentation";
import { inlineCodeFileLinkRegexFor } from "@t3tools/shared/markdownLinks";

function enrichedStyle(
  style: SelectableMarkdownTextProps["textStyle"],
  dark: boolean,
  fontScale: number,
): MarkdownStyle {
  const monospace = style.monoFontFamily;
  // The system family bolds only by weight, and Android bolds fallback glyphs only at a bold weight (app.config.ts).
  const boldFontWeight = "bold";
  // Keep the radius modest: iOS clips square table-cell borders without stroking the corner arcs.
  const block = {
    marginTop: 4,
    marginBottom: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: style.dividerColor,
  };
  const body = {
    color: style.color,
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    lineHeight: style.lineHeight,
    marginTop: 0,
    marginBottom: 8,
  };
  const heading = (level: number) => {
    const fontSize = style.headingFontSizes?.[level - 1] ?? style.fontSize * (1.6 - level * 0.1);
    return {
      ...body,
      color: style.strongColor,
      fontFamily: style.headingFontFamily,
      fontWeight: boldFontWeight,
      fontSize,
      lineHeight: fontSize * 1.35,
      marginTop: 8,
    };
  };
  return {
    paragraph: body,
    math: {
      fontSize: style.fontSize,
      color: style.color,
      backgroundColor: "transparent",
      padding: 8,
      marginTop: 4,
      marginBottom: 12,
    },
    inlineMath: { color: style.color },
    h1: heading(1),
    h2: heading(2),
    h3: heading(3),
    h4: heading(4),
    h5: heading(5),
    h6: heading(6),
    strong: {
      color: style.strongColor,
      fontFamily: style.boldFontFamily,
      fontWeight: boldFontWeight,
    },
    link: { color: style.linkColor, underline: true },
    code: {
      fontFamily: monospace,
      color: style.inlineCodeColor,
      backgroundColor: "transparent",
      borderColor: "transparent",
      fontSize: style.fontSize * 0.9,
    },
    codeBlock: {
      ...body,
      color: style.codeColor,
      backgroundColor: style.codeBlockBackgroundColor,
      fontFamily: monospace,
      fontSize: style.fontSize * 0.9,
      ...block,
      padding: 12,
      syntaxColors: dark
        ? {
            keyword: "#ff7b72",
            string: "#a5d6ff",
            number: "#79c0ff",
            constant: "#79c0ff",
            comment: "#8b949e",
            function: "#d2a8ff",
            type: "#ffa657",
            property: "#79c0ff",
            tag: "#7ee787",
            attribute: "#79c0ff",
          }
        : {
            keyword: "#cf222e",
            string: "#0a3069",
            number: "#0550ae",
            constant: "#0550ae",
            comment: "#6e7781",
            function: "#8250df",
            type: "#953800",
            property: "#0550ae",
            tag: "#116329",
            attribute: "#0550ae",
          },
    },
    blockquote: {
      ...body,
      color: style.mutedColor,
      backgroundColor: "transparent",
      borderColor: style.quoteMarkerColor,
      borderWidth: 2,
      gapWidth: 12,
    },
    list: {
      ...body,
      bulletColor: style.mutedColor,
      markerColor: style.mutedColor,
      // The bullet is centred on the gap's edge and scales with the system text size; the gap must too.
      gapWidth: 12 * fontScale,
    },
    thematicBreak: { color: style.dividerColor, height: 1, marginTop: 8, marginBottom: 8 },
    table: {
      ...body,
      ...block,
      headerFontFamily: style.boldFontFamily,
      headerTextColor: style.strongColor,
      headerBackgroundColor: style.codeBlockBackgroundColor,
      rowEvenBackgroundColor: "transparent",
      rowOddBackgroundColor: "transparent",
      cellPaddingHorizontal: 10,
      cellPaddingVertical: 7,
    },
    taskList: {
      checkedColor: style.linkColor,
      checkedTextColor: style.color,
      borderColor: style.mutedColor,
      checkedStrikethrough: false,
    },
  };
}

/**
 * Diagram and math fences, as web draws them, and code enriched-markdown cannot colour.
 * Diagrams and math stay native until the library reports them complete; fallback code keeps one block throughout.
 */
function codeBlockElement(
  block: MarkdownCodeBlock,
  textStyle: SelectableMarkdownTextProps["textStyle"],
  markdownStyle: MarkdownStyle,
  mathRenderingEnabled: boolean,
  scheme: HighlightScheme,
  accessibilityLabels: AccessibilityLabels,
  onCiteFormula: SelectableMarkdownTextProps["onCiteFormula"],
  citeFormulaLabel: string,
  selectionMenuConfig: TextSelectionMenuConfig,
): ReactElement | undefined {
  const renderer = codeFenceRenderer(block.language, mathRenderingEnabled);
  if (renderer.kind === "mermaid") {
    return block.isComplete ? (
      <MermaidCodeBlock code={block.code} textStyle={textStyle} />
    ) : undefined;
  }
  if (renderer.kind === "math") {
    return block.isComplete ? (
      <View style={{ minWidth: 0 }}>
        <EnrichedMarkdownText
          // A blank line would end the paragraph, and so the math, early.
          markdown={markdownWithWholeDisplayMath(
            `$$\n${block.code.replace(/\n\s*\n/g, "\n").trim()}\n$$`,
            true,
          )}
          markdownStyle={markdownStyle}
          md4cFlags={{ latexMath: true }}
          containerStyle={{ flexShrink: 1, minWidth: 0 }}
          flavor="github"
          selectable
          selectionColor={textStyle.selectionColor}
          selectionHandleColor={textStyle.selectionHandleColor}
          onSelectionCopy={notifyClipboardWriteStart}
          accessibilityLabels={accessibilityLabels}
          selectionMenuConfig={selectionMenuConfig}
        />
        {onCiteFormula ? (
          <View style={{ alignSelf: "flex-end" }}>
            <Button
              label={citeFormulaLabel}
              tone="text"
              size="compact"
              onPress={() => onCiteFormula(block.code.trim())}
            />
          </View>
        ) : null}
      </View>
    ) : undefined;
  }
  if (renderer.kind === "highlight" && markdownStyle.codeBlock) {
    return (
      <HighlightedCodeBlock
        code={block.code}
        fence={block.language}
        language={renderer.language}
        complete={block.isComplete}
        scheme={scheme}
        textStyle={textStyle}
        codeStyle={markdownStyle.codeBlock}
      />
    );
  }
  return undefined;
}

interface EnrichedMarkdownSegmentShared {
  readonly props: SelectableMarkdownTextProps;
  readonly fileHrefs: ReadonlySet<string>;
  readonly textLinkRegex: RegExp | null;
  readonly baseMarkdownStyle: MarkdownStyle;
  readonly baseLayoutStyleKey: string;
  readonly renderers: MarkdownRenderers;
  readonly resolveImageSource:
    | ((image: MarkdownImageOccurrence) => Promise<MarkdownImageSource | undefined>)
    | undefined;
  readonly accessibilityLabels: AccessibilityLabels;
  readonly selectionMenuConfig: TextSelectionMenuConfig;
  readonly copyLinksAs: "markdown" | undefined;
  readonly contextMenuItems: TextContextMenuItem[] | undefined;
  readonly onSelectionCopy: ((event: SelectionCopyEvent) => void) | undefined;
  readonly onLinkPress: (url: string) => void;
  readonly onLinkLongPress: ((event: { readonly url: string }) => void) | undefined;
  readonly onImagePress: ((url: string) => void) | undefined;
  readonly modelContextMenu: (url: string) => MarkdownFileContextMenu | undefined;
  readonly performMenuAction: (url: string, actionId: string) => void;
  readonly mathRenderingEnabled: boolean;
}

interface AndroidHighlightRange {
  readonly start: number;
  readonly end: number;
}

interface AndroidHeightFloorState {
  readonly layoutWidth: number | null;
  readonly naturalHeight: number | null;
  readonly naturalHeightKey: string | null;
  readonly renderedBottom: number | null;
  readonly renderedBottomKey: string | null;
  readonly tailRange: AndroidHighlightRange | null;
  readonly tailRangeMarkdown: string | null;
  readonly tailBlockCovered: boolean;
  readonly minHeight: number | undefined;
  readonly marginBottom: number | undefined;
  readonly adjustmentKey: string | null;
}

export const INITIAL_ANDROID_HEIGHT_FLOOR: AndroidHeightFloorState = {
  layoutWidth: null,
  naturalHeight: null,
  naturalHeightKey: null,
  renderedBottom: null,
  renderedBottomKey: null,
  tailRange: null,
  tailRangeMarkdown: null,
  tailBlockCovered: false,
  minHeight: undefined,
  marginBottom: undefined,
  adjustmentKey: null,
};

type AndroidHeightFloorEvent =
  | {
      readonly kind: "layout";
      readonly width: number;
      readonly height: number;
      readonly markdown: string;
      readonly layoutKey?: string;
      readonly canTrim?: boolean;
    }
  | {
      readonly kind: "renderedText";
      readonly text: string;
      readonly blocks: ReadonlyArray<RenderedTextBlock>;
      readonly markdown: string;
    }
  | {
      readonly kind: "highlightLayout";
      readonly renderedBottom: number | null;
      readonly markdown: string;
      readonly layoutKey?: string;
      readonly canTrim?: boolean;
    };

const SEGMENT_CONTAINER_STYLE = { flexShrink: 1, minWidth: 0 } as const;
const SEGMENT_TRIM_WRAPPER_STYLE = { flexShrink: 1, minWidth: 0, overflow: "hidden" } as const;
const ANDROID_STYLE_PROBE_DELAY_MS = 80;
const ANDROID_STYLE_PROBE_BACKUP_DELAY_MS = 300;
const THEMATIC_BREAK_LINE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const REFERENCE_DEFINITION_LINE = /^ {0,3}\[[^\]]+\]:[ \t]*\S/;
const FENCE_OPEN_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_LINE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const EMPTY_ADMONITION_LINE = /^\[![A-Za-z]+\][ \t]*$/;
const EMPTY_TASK_ITEM_LINE = /^ {0,3}(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\][ \t]*$/;

/**
 * Trimming to `renderedBottom` is only safe when the segment's tail is covered by Android's
 * `highlightBlockViews()` (prose, lists, tables, native code blocks, non-empty blockquotes).
 * Trailing thematic breaks, display math, non-native BlockSlots, and inline images are excluded.
 */
export function canTrimAndroidTrailingSpace(
  markdown: string,
  mathRenderingEnabled: boolean,
): boolean {
  const lines = markdown.split(/\r\n|\r|\n/);
  let lastIndex = lines.length - 1;
  while (lastIndex >= 0) {
    const trimmed = lines[lastIndex]!.trim();
    if (trimmed.length === 0 || REFERENCE_DEFINITION_LINE.test(lines[lastIndex]!)) {
      lastIndex -= 1;
      continue;
    }
    break;
  }
  if (lastIndex < 0) return false;

  const strippedLast = lines[lastIndex]!.replace(/^(?:[ \t]*>[ \t]?)+/, "");
  if (strippedLast.trim().length === 0) return false;
  const strippedListItem = strippedLast.replace(/^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/, "");
  if (THEMATIC_BREAK_LINE.test(strippedLast) || THEMATIC_BREAK_LINE.test(strippedListItem)) {
    return false;
  }
  if (EMPTY_ADMONITION_LINE.test(strippedLast)) return false;
  if (EMPTY_TASK_ITEM_LINE.test(strippedLast)) return false;
  if (mathRenderingEnabled && /(?:\$\$|\\\])[ \t]*$/.test(strippedLast)) return false;
  if (/!\[|<img\b/i.test(strippedLast)) return false;
  if (markdown.includes("![") && /[)\]][ \t]*$/.test(strippedLast)) {
    for (let index = lastIndex - 1; index >= 0; index -= 1) {
      const content = lines[index]!.replace(/^(?:[ \t]*>[ \t]?)+/, "");
      if (content.trim().length === 0) break;
      if (content.includes("![")) return false;
    }
  }

  if (markdown.includes("```") || markdown.includes("~~~")) {
    let openFence: {
      readonly char: string;
      readonly length: number;
      readonly language: string;
    } | null = null;
    let lastFenceLanguage: string | null = null;
    let lastFenceClosedAt = -1;
    for (let index = 0; index <= lastIndex; index += 1) {
      const content = lines[index]!.replace(/^(?:[ \t]*>[ \t]?)+/, "");
      if (openFence === null) {
        const match = FENCE_OPEN_LINE.exec(content);
        if (!match) continue;
        const marker = match[1]!;
        const info = match[2]!;
        if (marker[0] === "`" && info.includes("`")) continue;
        const language = info.trim().split(/\s+/)[0] ?? "";
        openFence = { char: marker[0]!, length: marker.length, language };
      } else {
        const match = FENCE_CLOSE_LINE.exec(content);
        if (match && match[1]![0] === openFence.char && match[1]!.length >= openFence.length) {
          lastFenceLanguage = openFence.language;
          lastFenceClosedAt = index;
          openFence = null;
        }
      }
    }
    if (openFence !== null) {
      return codeFenceRenderer(openFence.language, mathRenderingEnabled).kind === "native";
    }
    if (lastFenceClosedAt === lastIndex) {
      return codeFenceRenderer(lastFenceLanguage ?? "", mathRenderingEnabled).kind === "native";
    }
  }

  return true;
}

export function resolveAndroidTailHighlightRange(
  text: string,
  blocks: ReadonlyArray<RenderedTextBlock>,
): AndroidHighlightRange | null {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (block.end <= block.start) continue;
    if (block.kind !== "text") {
      return { start: block.start, end: block.end };
    }
    let end = Math.min(block.end, text.length);
    while (end > block.start) {
      while (end > block.start && (text[end - 1] === "\n" || text[end - 1] === "\r")) {
        end -= 1;
      }
      if (end <= block.start) break;
      const prevBreak = text.lastIndexOf("\n", end - 1);
      const start = prevBreak >= block.start ? prevBreak + 1 : block.start;
      if (text.slice(start, end).trim().length > 0) {
        return { start, end };
      }
      end = start;
    }
  }
  return null;
}

function resolveAndroidHeightAdjustment(
  naturalHeight: number | null,
  renderedBottom: number | null,
  canTrim: boolean,
): {
  readonly minHeight: number | undefined;
  readonly marginBottom: number | undefined;
} {
  if (naturalHeight === null || renderedBottom === null || renderedBottom <= 0) {
    return { minHeight: undefined, marginBottom: undefined };
  }
  if (renderedBottom > naturalHeight + 1) {
    return { minHeight: renderedBottom, marginBottom: undefined };
  }
  if (canTrim) {
    const trim = Math.ceil(renderedBottom - naturalHeight);
    if (trim < -1) {
      return { minHeight: undefined, marginBottom: trim };
    }
  }
  return { minHeight: undefined, marginBottom: undefined };
}

function rangesEqual(
  left: AndroidHighlightRange | null,
  right: AndroidHighlightRange | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.start === right.start && left.end === right.end;
}

function isAndroidTailBlockCovered(
  blocks: ReadonlyArray<RenderedTextBlock>,
  tailRange: AndroidHighlightRange | null,
): boolean {
  if (tailRange === null || blocks.length === 0) return false;
  const lastBlock = blocks[blocks.length - 1]!;
  return (
    lastBlock.end > lastBlock.start &&
    tailRange.start >= lastBlock.start &&
    tailRange.end <= lastBlock.end
  );
}

export function reduceAndroidHeightFloor(
  state: AndroidHeightFloorState,
  event: AndroidHeightFloorEvent,
): AndroidHeightFloorState {
  if (event.kind === "layout") {
    const layoutKey = event.layoutKey ?? event.markdown;
    const canTrim = (event.canTrim ?? true) && state.tailBlockCovered;
    const widthChanged = state.layoutWidth !== null && state.layoutWidth !== event.width;
    const activeMinHeight =
      !widthChanged && state.adjustmentKey === layoutKey ? state.minHeight : undefined;
    const floorClamped = activeMinHeight !== undefined && event.height <= activeMinHeight + 1;
    const naturalHeight = floorClamped
      ? state.naturalHeightKey === layoutKey
        ? state.naturalHeight
        : null
      : event.height;
    const naturalHeightKey = naturalHeight === null ? null : layoutKey;

    const naturalHeightShrank =
      !widthChanged &&
      !floorClamped &&
      naturalHeight !== null &&
      state.naturalHeightKey === layoutKey &&
      state.naturalHeight !== null &&
      naturalHeight < state.naturalHeight - 1;
    const renderedStale =
      widthChanged || naturalHeightShrank || state.renderedBottomKey !== layoutKey;
    const renderedBottom = renderedStale ? null : state.renderedBottom;
    const renderedBottomKey = renderedStale ? null : state.renderedBottomKey;

    const adjustment = resolveAndroidHeightAdjustment(naturalHeight, renderedBottom, canTrim);
    const hasAdjustment =
      adjustment.minHeight !== undefined || adjustment.marginBottom !== undefined;
    return {
      ...state,
      layoutWidth: event.width,
      naturalHeight,
      naturalHeightKey,
      renderedBottom,
      renderedBottomKey,
      minHeight: adjustment.minHeight,
      marginBottom: adjustment.marginBottom,
      adjustmentKey: hasAdjustment ? layoutKey : null,
    };
  }
  if (event.kind === "renderedText") {
    const nextRange = resolveAndroidTailHighlightRange(event.text, event.blocks);
    const tailBlockCovered = isAndroidTailBlockCovered(event.blocks, nextRange);
    if (nextRange === null) {
      return {
        ...state,
        tailRange: null,
        tailRangeMarkdown: event.markdown,
        tailBlockCovered: false,
        renderedBottom: null,
        renderedBottomKey: null,
        minHeight: undefined,
        marginBottom: undefined,
        adjustmentKey: null,
      };
    }
    const sameRange = rangesEqual(state.tailRange, nextRange);
    if (
      sameRange &&
      state.tailRangeMarkdown === event.markdown &&
      state.tailBlockCovered === tailBlockCovered
    ) {
      return state;
    }
    return {
      ...state,
      tailRange: sameRange ? state.tailRange : nextRange,
      tailRangeMarkdown: event.markdown,
      tailBlockCovered,
      renderedBottom: null,
      renderedBottomKey: null,
      minHeight: undefined,
      marginBottom: undefined,
      adjustmentKey: null,
    };
  }
  const layoutKey = event.layoutKey ?? event.markdown;
  const canTrim = (event.canTrim ?? true) && state.tailBlockCovered;
  if (state.tailRangeMarkdown !== event.markdown) return state;
  if (event.renderedBottom === null || event.renderedBottom <= 0) {
    return {
      ...state,
      renderedBottom: null,
      renderedBottomKey: null,
      minHeight: undefined,
      marginBottom: undefined,
      adjustmentKey: null,
    };
  }
  const naturalHeight = state.naturalHeightKey === layoutKey ? state.naturalHeight : null;
  const adjustment = resolveAndroidHeightAdjustment(naturalHeight, event.renderedBottom, canTrim);
  const hasAdjustment = adjustment.minHeight !== undefined || adjustment.marginBottom !== undefined;
  return {
    ...state,
    renderedBottom: event.renderedBottom,
    renderedBottomKey: layoutKey,
    minHeight: adjustment.minHeight,
    marginBottom: adjustment.marginBottom,
    adjustmentKey: hasAdjustment ? layoutKey : null,
  };
}

/** One native document chunk. Each owns its link state, so splitting a reply keeps link pills per chunk. */
function EnrichedMarkdownSegment(props: {
  readonly markdown: string;
  readonly taskIndexOffset: number;
  readonly shared: EnrichedMarkdownSegmentShared;
}) {
  const { markdown, taskIndexOffset, shared } = props;
  const t = useUiTranslation();
  const isAndroid = Platform.OS === "android";
  const probeAndroidHeight = isAndroid && shared.props.streaming !== true;
  const [parsedLinkUrls, setParsedLinkUrls] = useState<ReadonlyArray<string>>([]);

  const onLinksChange = (links: MarkdownLinkOccurrence[]) => {
    const urls = [...new Set(links.map((link) => link.url))];
    setParsedLinkUrls((previous) =>
      previous.length === urls.length && previous.every((url, index) => url === urls[index])
        ? previous
        : urls,
    );
  };
  // Recognized text links are added as the text is drawn, so onLinksChange never reports them.
  const textLinkKey = useMemo(
    () =>
      shared.textLinkRegex
        ? [...new Set(markdown.match(new RegExp(shared.textLinkRegex.source, "gu")) ?? [])].join(
            "\n",
          )
        : "",
    [markdown, shared.textLinkRegex],
  );
  const linkUrls = textLinkKey
    ? [...new Set([...parsedLinkUrls, ...textLinkKey.split("\n")])]
    : parsedLinkUrls;
  const { linkVariants, linkPillContent } = useEnrichedLinkVariants(
    linkUrls,
    shared.props,
    shared.fileHrefs,
  );
  const markdownStyle = useMemo(
    () => ({ ...shared.baseMarkdownStyle, linkVariants }),
    [shared.baseMarkdownStyle, linkVariants],
  );
  const linkLayoutKey = useMemo(() => {
    const entries = linkPillContent ? Object.entries(linkPillContent) : [];
    if (entries.length === 0) return "";
    return entries
      .map(([url, content]) => {
        const variant = linkVariants?.[enrichedLinkVariantPattern(url)];
        return `${url}\u001f${content.label ?? ""}\u001f${content.iconUri ? 1 : 0}\u001f${variant?.pill ? 1 : 0}\u001f${variant?.fontFamily ?? ""}`;
      })
      .join("\u001e");
  }, [linkPillContent, linkVariants]);
  const androidStyleKey = linkLayoutKey
    ? `${shared.baseLayoutStyleKey}\u001d${linkLayoutKey}`
    : shared.baseLayoutStyleKey;
  const androidLayoutKey = `${androidStyleKey}\0${markdown}`;
  const androidCanTrim = useMemo(
    () => (isAndroid ? canTrimAndroidTrailingSpace(markdown, shared.mathRenderingEnabled) : false),
    [isAndroid, markdown, shared.mathRenderingEnabled],
  );

  // On Android, Yoga sizes EnrichedMarkdown with StaticLayout while its text draws in
  // AppCompatTextView; OEM fonts (e.g. HyperOS) can diverge in either direction.
  const androidFloorRef = useRef<AndroidHeightFloorState>(INITIAL_ANDROID_HEIGHT_FLOOR);
  const [androidTailProbe, setAndroidTailProbe] = useState<{
    readonly markdown: string;
    readonly range: AndroidHighlightRange;
  } | null>(null);
  const [androidAdjustment, setAndroidAdjustment] = useState<{
    readonly key: string;
    readonly minHeight: number | undefined;
    readonly marginBottom: number | undefined;
  } | null>(null);
  const [trackedProbeInputs, setTrackedProbeInputs] = useState<{
    readonly styleKey: string;
    readonly markdown: string;
  }>({ styleKey: androidStyleKey, markdown });
  const [probeGeneration, setProbeGeneration] = useState(0);
  if (
    isAndroid &&
    (trackedProbeInputs.styleKey !== androidStyleKey || trackedProbeInputs.markdown !== markdown)
  ) {
    setTrackedProbeInputs({ styleKey: androidStyleKey, markdown });
    if (probeAndroidHeight) {
      setProbeGeneration((generation) => generation + 1);
    }
  }
  const [settledProbe, setSettledProbe] = useState<{
    readonly generation: number;
    readonly pass: 0 | 1;
  }>({ generation: 0, pass: 0 });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-probes native EnrichedMarkdown highlights after its async render executor settles a style, markdown, or width change
  useEffect(() => {
    if (!probeAndroidHeight || probeGeneration === 0) return;
    let backupTimer: ReturnType<typeof setTimeout> | undefined;
    const primaryTimer = setTimeout(() => {
      setSettledProbe({ generation: probeGeneration, pass: 0 });
      backupTimer = setTimeout(() => {
        const current = androidFloorRef.current;
        const needsBackup =
          current.renderedBottomKey !== androidLayoutKey ||
          current.minHeight !== undefined ||
          current.marginBottom !== undefined;
        if (needsBackup) {
          setSettledProbe({ generation: probeGeneration, pass: 1 });
        }
      }, ANDROID_STYLE_PROBE_BACKUP_DELAY_MS - ANDROID_STYLE_PROBE_DELAY_MS);
    }, ANDROID_STYLE_PROBE_DELAY_MS);
    return () => {
      clearTimeout(primaryTimer);
      if (backupTimer !== undefined) clearTimeout(backupTimer);
    };
  }, [probeAndroidHeight, probeGeneration, androidLayoutKey]);

  const applyAndroidFloorEvent = (event: AndroidHeightFloorEvent) => {
    const previous = androidFloorRef.current;
    const next = reduceAndroidHeightFloor(previous, event);
    androidFloorRef.current = next;
    if (
      event.kind === "layout" &&
      previous.layoutWidth !== null &&
      previous.layoutWidth !== event.width &&
      previous.adjustmentKey === (event.layoutKey ?? event.markdown) &&
      previous.minHeight !== undefined
    ) {
      setProbeGeneration((generation) => generation + 1);
    }
    if (
      next.tailRange !== previous.tailRange ||
      next.tailRangeMarkdown !== previous.tailRangeMarkdown
    ) {
      setAndroidTailProbe(
        next.tailRange !== null && next.tailRangeMarkdown !== null
          ? { markdown: next.tailRangeMarkdown, range: next.tailRange }
          : null,
      );
    }
    if (
      next.minHeight !== previous.minHeight ||
      next.marginBottom !== previous.marginBottom ||
      next.adjustmentKey !== previous.adjustmentKey
    ) {
      setAndroidAdjustment(
        next.adjustmentKey !== null &&
          (next.minHeight !== undefined || next.marginBottom !== undefined)
          ? {
              key: next.adjustmentKey,
              minHeight: next.minHeight,
              marginBottom: next.marginBottom,
            }
          : null,
      );
    }
  };

  // Keep layout tracking active while streaming so the final Yoga size is ready when probing turns on.
  const onAndroidLayout = isAndroid
    ? (event: LayoutChangeEvent) => {
        const { width, height } = event.nativeEvent.layout;
        applyAndroidFloorEvent({
          kind: "layout",
          width,
          height,
          markdown,
          layoutKey: androidLayoutKey,
          canTrim: androidCanTrim,
        });
      }
    : undefined;

  const androidProbeSettled = probeAndroidHeight && settledProbe.generation === probeGeneration;

  // Toggling this listener off during a post-mount markdown pause causes native
  // setEnableRenderedTextChange(true) to re-emit even when plain renderedText is unchanged (e.g. task toggles).
  const onAndroidRenderedTextChange = androidProbeSettled
    ? (event: RenderedTextChangeEvent) => {
        applyAndroidFloorEvent({
          kind: "renderedText",
          text: event.text,
          blocks: event.blocks,
          markdown,
        });
      }
    : undefined;

  const androidProbeReady =
    androidProbeSettled && androidTailProbe !== null && androidTailProbe.markdown === markdown;
  const androidTailRange = androidProbeReady ? androidTailProbe.range : null;
  const androidProbePass = settledProbe.pass;

  const androidHighlights = useMemo<ReadonlyArray<TextHighlight> | undefined>(
    () =>
      androidTailRange !== null
        ? [
            {
              start: androidTailRange.start,
              end: androidTailRange.end,
              color: "transparent",
              borderRadius: androidProbePass,
              padding: 0,
            },
          ]
        : undefined,
    [androidTailRange, androidProbePass],
  );

  const onAndroidHighlightLayout = probeAndroidHeight
    ? (event: HighlightLayoutEvent) => {
        if (androidHighlights === undefined) return;
        const rect = event.highlights[0];
        applyAndroidFloorEvent({
          kind: "highlightLayout",
          renderedBottom: rect ? Math.ceil(rect.y + rect.height) : null,
          markdown,
          layoutKey: androidLayoutKey,
          canTrim: androidCanTrim,
        });
      }
    : undefined;
  const linkRecognition = useMemo(
    () => ({ text: shared.textLinkRegex ?? undefined }),
    [shared.textLinkRegex],
  );
  const linkContextMenuItems =
    Platform.OS === "ios" &&
    (shared.props.fileContextMenu || shared.props.onLinkPress || shared.props.onImagePress)
      ? Object.fromEntries(
          linkUrls.map((url) => {
            const menu = shared.modelContextMenu(url) ??
              shared.props.fileContextMenu?.(url) ?? {
                title: parseLeadingSlashSkillHref(url) ?? url,
                actions: [
                  { id: "enriched-open-link", title: t("Open link") },
                  { id: "enriched-copy-link", title: t("Copy link") },
                  { id: "enriched-share-link", title: t("Share link") },
                ],
              };
            return [
              enrichedLinkVariantPattern(url),
              menu.actions.map((action) => ({
                text: action.title,
                disabled: "disabled" in action && action.disabled,
                onPress: () => shared.performMenuAction(url, action.id),
              })),
            ];
          }),
        )
      : undefined;
  // Native counts checkboxes per rendered document, so restore the reply-wide index.
  const onTaskListItemPress = shared.props.onTaskListItemPress
    ? (event: TaskListItemPressEvent) =>
        shared.props.onTaskListItemPress?.({
          index: event.index + taskIndexOffset,
          checked: event.checked,
          text: event.text,
        })
    : undefined;
  const activeAndroidAdjustment =
    probeAndroidHeight && androidAdjustment?.key === androidLayoutKey
      ? androidAdjustment
      : undefined;
  const androidMinHeight = activeAndroidAdjustment?.minHeight;
  const androidMarginBottom = activeAndroidAdjustment?.marginBottom;
  const containerStyle = useMemo(() => {
    if (androidMinHeight !== undefined) {
      return { flexShrink: 1, minWidth: 0, minHeight: androidMinHeight };
    }
    if (androidMarginBottom !== undefined) {
      return { flexShrink: 1, minWidth: 0, marginBottom: androidMarginBottom };
    }
    return SEGMENT_CONTAINER_STYLE;
  }, [androidMinHeight, androidMarginBottom]);
  const content = (
    <EnrichedMarkdownText
      markdown={markdown}
      markdownStyle={markdownStyle}
      writingDirection={shared.props.writingDirection}
      onLinksChange={onLinksChange}
      renderers={shared.renderers}
      resolveImageSource={shared.resolveImageSource}
      onImagePress={shared.onImagePress ? ({ url }) => shared.onImagePress?.(url) : undefined}
      linkRecognition={linkRecognition}
      containerStyle={containerStyle}
      flavor="github"
      selectable
      contextMenuItems={shared.contextMenuItems}
      copyLinksAs={shared.copyLinksAs}
      onCopyPress={notifyClipboardWriteStart}
      onSelectionCopy={shared.onSelectionCopy}
      selectionMenuConfig={shared.selectionMenuConfig}
      selectionColor={shared.props.textStyle.selectionColor}
      selectionHandleColor={shared.props.textStyle.selectionHandleColor}
      md4cFlags={{
        latexMath: shared.mathRenderingEnabled,
        hardSoftBreaks: shared.props.preserveSoftBreaks ?? false,
        admonitions: true,
        preserveWindowsPaths: true,
      }}
      enableTaskListItemToggle={shared.props.onTaskListItemPress !== undefined}
      onTaskListItemPress={onTaskListItemPress}
      enableCodeBlockWrapToggle
      spoilerOverlay="solid"
      onLinkPress={
        shared.props.onLinkPress || shared.props.onImagePress
          ? ({ url }) => shared.onLinkPress(url)
          : undefined
      }
      onLinkLongPress={shared.onLinkLongPress}
      linkContextMenuItems={linkContextMenuItems}
      linkPillContent={linkPillContent}
      accessibilityLabels={shared.accessibilityLabels}
      onLayout={onAndroidLayout}
      highlights={androidHighlights}
      onRenderedTextChange={onAndroidRenderedTextChange}
      onHighlightLayout={onAndroidHighlightLayout}
    />
  );
  if (!isAndroid) return content;
  return (
    <View
      style={
        androidMarginBottom !== undefined ? SEGMENT_TRIM_WRAPPER_STYLE : SEGMENT_CONTAINER_STYLE
      }
    >
      {content}
    </View>
  );
}

export type MarkdownTableAlignment = "left" | "center" | "right";

export interface ParsedMarkdownTable {
  readonly headers: ReadonlyArray<string>;
  readonly alignments: ReadonlyArray<MarkdownTableAlignment>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
  readonly rawMarkdown: string;
}

export type MarkdownTableSplitSegment =
  | { readonly kind: "markdown"; readonly markdown: string; readonly taskIndexOffset: number }
  | { readonly kind: "table"; readonly table: ParsedMarkdownTable };

export type TableCellSpan =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "bold"; readonly text: string }
  | { readonly kind: "italic"; readonly text: string }
  | { readonly kind: "strike"; readonly text: string }
  | { readonly kind: "link"; readonly text: string; readonly href: string };

const INDENTED_CODE_LINE = /^(?: {4}|\t)/;
const TABLE_BLOCK_INTERRUPT_LINE =
  /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$|(?:[-+*]|\d+[.)])[ \t]+)/;
const TASK_LIST_LINE = /^(?:[ \t]*>[ \t]?)*[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\](?:[ \t]|$)/;
const INLINE_CELL_TOKEN =
  /(`+)([^`]+?)\1|\[((?:\\.|[^\]])+)\]\((?:<([^>\n]+)>|([^)\s]+))\)|\*\*((?:\\.|[^*])+)\*\*|__((?:\\.|[^_])+)__|~~((?:\\.|[^~])+)~~|\*((?:\\.|[^*\s])(?:\\.|[^*])*?)\*/g;

function hasUnescapedPipe(line: string): boolean {
  let backslashes = 0;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === "|" && backslashes % 2 === 0) {
      return true;
    }
    backslashes = 0;
  }
  return false;
}

function parseTableRowCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|")) {
    let trailingSlashes = 0;
    for (let index = trimmed.length - 2; index >= 0 && trimmed[index] === "\\"; index -= 1) {
      trailingSlashes += 1;
    }
    if (trailingSlashes % 2 === 0) {
      trimmed = trimmed.slice(0, -1);
    }
  }
  const cells: string[] = [];
  let current = "";
  let index = 0;
  while (index < trimmed.length) {
    const ch = trimmed[index]!;
    if (ch === "\\") {
      let slashCount = 0;
      while (index + slashCount < trimmed.length && trimmed[index + slashCount] === "\\") {
        slashCount += 1;
      }
      if (trimmed[index + slashCount] === "|") {
        // Consume one backslash escaping the pipe; preserve any preceding paired backslashes.
        current += "\\".repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 1) {
          current += "|";
          index += slashCount + 1;
          continue;
        }
        index += slashCount;
        continue;
      }
      current += "\\".repeat(slashCount);
      index += slashCount;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      index += 1;
      continue;
    }
    current += ch;
    index += 1;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiterRow(line: string): ReadonlyArray<MarkdownTableAlignment> | null {
  if (INDENTED_CODE_LINE.test(line) || !hasUnescapedPipe(line)) {
    return null;
  }
  const cells = parseTableRowCells(line);
  if (cells.length === 0) return null;
  const alignments: MarkdownTableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) {
      alignments.push("center");
    } else if (cell.endsWith(":")) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function tryParseTableAt(
  lines: ReadonlyArray<string>,
  startIndex: number,
): { readonly table: ParsedMarkdownTable; readonly nextIndex: number } | null {
  if (startIndex + 1 >= lines.length) return null;
  const headerLine = lines[startIndex]!;
  const delimiterLine = lines[startIndex + 1]!;
  if (
    headerLine.trim().length === 0 ||
    INDENTED_CODE_LINE.test(headerLine) ||
    /^ {0,3}>/.test(headerLine) ||
    !hasUnescapedPipe(headerLine)
  ) {
    return null;
  }
  const alignments = parseTableDelimiterRow(delimiterLine);
  if (alignments === null) return null;
  const headers = parseTableRowCells(headerLine);
  if (headers.length === 0 || headers.length !== alignments.length) {
    return null;
  }
  const rows: Array<ReadonlyArray<string>> = [];
  let cursor = startIndex + 2;
  while (cursor < lines.length) {
    const line = lines[cursor]!;
    if (
      line.trim().length === 0 ||
      INDENTED_CODE_LINE.test(line) ||
      FENCE_OPEN_LINE.test(line) ||
      TABLE_BLOCK_INTERRUPT_LINE.test(line) ||
      !hasUnescapedPipe(line)
    ) {
      break;
    }
    const parsed = parseTableRowCells(line);
    rows.push(Array.from({ length: headers.length }, (_, column) => parsed[column] ?? ""));
    cursor += 1;
  }
  return {
    table: {
      headers,
      alignments,
      rows,
      rawMarkdown: lines.slice(startIndex, cursor).join("\n"),
    },
    nextIndex: cursor,
  };
}

/** Parses a standalone GFM Markdown table string into structured headers, alignments, and rows. */
export function parseMarkdownTable(markdown: string): ParsedMarkdownTable | null {
  const lines = markdown.trim().split(/\r\n|\r|\n/);
  if (lines.length < 2) return null;
  const parsed = tryParseTableAt(lines, 0);
  if (parsed === null || parsed.nextIndex !== lines.length) return null;
  return parsed.table;
}

/**
 * Splits a Markdown document into alternating markdown and standalone GFM table segments,
 * skipping tables inside fenced code blocks and preserving document-wide task checkbox offsets.
 */
export function splitMarkdownTables(
  markdown: string,
  initialTaskIndexOffset = 0,
): ReadonlyArray<MarkdownTableSplitSegment> {
  if (!markdown.includes("|") || !markdown.includes("-")) {
    return [{ kind: "markdown", markdown, taskIndexOffset: initialTaskIndexOffset }];
  }
  const lines = markdown.split(/\r\n|\r|\n/);
  const segments: MarkdownTableSplitSegment[] = [];
  let buffer: string[] = [];
  let taskIndexOffset = initialTaskIndexOffset;
  let bufferTasks = 0;
  let foundTable = false;
  let openFence: { readonly char: string; readonly length: number } | null = null;

  const flushBuffer = () => {
    if (buffer.length === 0) return;
    const chunk = buffer.join("\n").replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
    if (chunk.trim().length > 0) {
      segments.push({ kind: "markdown", markdown: chunk, taskIndexOffset });
      taskIndexOffset += bufferTasks;
    }
    buffer = [];
    bufferTasks = 0;
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (openFence === null) {
      const fenceMatch = FENCE_OPEN_LINE.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1]!;
        const info = fenceMatch[2]!;
        if (marker[0] !== "`" || !info.includes("`")) {
          openFence = { char: marker[0]!, length: marker.length };
          buffer.push(line);
          index += 1;
          continue;
        }
      }
      const parsed = tryParseTableAt(lines, index);
      if (parsed !== null) {
        foundTable = true;
        flushBuffer();
        segments.push({ kind: "table", table: parsed.table });
        index = parsed.nextIndex;
        continue;
      }
      if (TASK_LIST_LINE.test(line)) {
        bufferTasks += 1;
      }
      buffer.push(line);
      index += 1;
      continue;
    }

    const closeMatch = FENCE_CLOSE_LINE.exec(line);
    if (
      closeMatch &&
      closeMatch[1]![0] === openFence.char &&
      closeMatch[1]!.length >= openFence.length
    ) {
      openFence = null;
    }
    buffer.push(line);
    index += 1;
  }

  if (!foundTable) {
    return [{ kind: "markdown", markdown, taskIndexOffset: initialTaskIndexOffset }];
  }
  flushBuffer();
  return segments;
}

function unescapeCellText(text: string): string {
  return text.replace(/\\([\\`*_{}[\]()#+\-.!|&~])/g, "$1");
}

function normalizeCellLineBreaks(cell: string): string {
  return cell.replace(/<br\s*\/?>|&#10;|&#x0*a;/gi, "\n");
}

/** Tokenizes common inline Markdown spans inside a table cell for clean native rendering. */
export function parseTableCellSpans(cell: string): ReadonlyArray<TableCellSpan> {
  const normalized = normalizeCellLineBreaks(cell);
  const spans: TableCellSpan[] = [];
  let cursor = 0;

  for (const match of normalized.matchAll(INLINE_CELL_TOKEN)) {
    const start = match.index;
    if (start > cursor) {
      spans.push({ kind: "text", text: unescapeCellText(normalized.slice(cursor, start)) });
    }
    if (match[1] !== undefined && match[2] !== undefined) {
      spans.push({ kind: "code", text: match[2].trim() });
    } else if (match[3] !== undefined && (match[4] !== undefined || match[5] !== undefined)) {
      const rawLabel = match[3];
      const label =
        rawLabel.startsWith("`") && rawLabel.endsWith("`") && rawLabel.length >= 2
          ? rawLabel.slice(1, -1)
          : unescapeCellText(rawLabel);
      spans.push({
        kind: "link",
        text: label,
        href: unescapeCellText(match[4] ?? match[5] ?? ""),
      });
    } else if (match[6] !== undefined || match[7] !== undefined) {
      spans.push({ kind: "bold", text: unescapeCellText(match[6] ?? match[7] ?? "") });
    } else if (match[8] !== undefined) {
      spans.push({ kind: "strike", text: unescapeCellText(match[8]) });
    } else if (match[9] !== undefined) {
      spans.push({ kind: "italic", text: unescapeCellText(match[9]) });
    }
    cursor = start + match[0].length;
  }

  if (cursor < normalized.length) {
    spans.push({ kind: "text", text: unescapeCellText(normalized.slice(cursor)) });
  }
  return spans.length > 0 ? spans : [{ kind: "text", text: "" }];
}

/** Extracts plain cell text (stripping inline Markdown syntax) for CSV export and width estimation. */
export function tableCellPlainText(cell: string): string {
  return parseTableCellSpans(cell)
    .map((span) => span.text)
    .join("")
    .replace(/\r?\n/g, " ");
}

function formatCsvCell(value: string): string {
  return /[",\r\n\u2028\u2029]/.test(value) || value !== value.trim()
    ? `"${value.replaceAll('"', '""')}"`
    : value;
}

/** Serializes a parsed Markdown table into RFC 4180 CSV text. */
export function serializeMarkdownTableToCsv(table: ParsedMarkdownTable): string {
  const allRows: ReadonlyArray<ReadonlyArray<string>> = [table.headers, ...table.rows];
  return allRows
    .map((row) => row.map((cell) => formatCsvCell(tableCellPlainText(cell))).join(","))
    .join("\n");
}

function visualTextLength(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0x2e7f ? 1.85 : 1;
  }
  return units;
}

function computeTableColumnWidths(
  table: ParsedMarkdownTable,
  options: {
    readonly containerWidth: number;
    readonly fontSize: number;
    readonly minColumnWidth: number;
    readonly maxColumnWidth: number;
    readonly cellHorizontalPadding: number;
  },
): ReadonlyArray<number> {
  const columnCount = table.headers.length;
  if (columnCount === 0) return [];
  const charPx = Math.max(7, options.fontSize * 0.56);
  const natural = Array.from({ length: columnCount }, (_, column) => {
    let maxUnits = visualTextLength(tableCellPlainText(table.headers[column] ?? "")) * 1.06;
    for (const row of table.rows) {
      const units = visualTextLength(tableCellPlainText(row[column] ?? ""));
      if (units > maxUnits) maxUnits = units;
    }
    const estimated = Math.ceil(maxUnits * charPx + options.cellHorizontalPadding * 2 + 6);
    return Math.max(options.minColumnWidth, Math.min(options.maxColumnWidth, estimated));
  });
  const naturalTotal = natural.reduce((sum, width) => sum + width, 0);
  if (options.containerWidth > 0 && naturalTotal < options.containerWidth) {
    const scale = options.containerWidth / naturalTotal;
    let allocated = 0;
    return natural.map((width, index) => {
      if (index === natural.length - 1) {
        return Math.max(options.minColumnWidth, Math.floor(options.containerWidth - allocated));
      }
      const scaled = Math.floor(width * scale);
      allocated += scaled;
      return scaled;
    });
  }
  return natural;
}

function withOccurrenceKeys<T>(
  items: ReadonlyArray<T>,
  labelOf: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const label = labelOf(item);
    const count = seen.get(label) ?? 0;
    seen.set(label, count + 1);
    return { key: `${label}#${count}`, item };
  });
}

function TableCellContent(props: {
  readonly cell: string;
  readonly header?: boolean;
  readonly alignment: MarkdownTableAlignment;
  readonly textStyle: SelectableMarkdownTextProps["textStyle"];
  readonly onLinkPress?: ((href: string) => void) | undefined;
}) {
  const spans = withOccurrenceKeys(
    parseTableCellSpans(props.cell),
    (span) => `${span.kind}:${span.text}`,
  );
  const baseFontSize = Math.max(12, props.textStyle.fontSize - 1);
  const baseLineHeight = Math.round(baseFontSize * 1.42);
  return (
    <RNText
      selectable
      style={{
        color: props.header ? props.textStyle.strongColor : props.textStyle.color,
        fontFamily: props.header ? props.textStyle.boldFontFamily : props.textStyle.fontFamily,
        fontWeight: props.header ? "600" : "400",
        fontSize: baseFontSize,
        lineHeight: baseLineHeight,
        textAlign: props.alignment,
      }}
    >
      {spans.map(({ key, item: span }) => {
        if (span.kind === "code") {
          return (
            <RNText
              key={key}
              style={{
                fontFamily: props.textStyle.monoFontFamily,
                fontSize: Math.max(11, Math.round(baseFontSize * 0.9)),
                color: props.textStyle.inlineCodeColor,
                backgroundColor: props.textStyle.codeBackgroundColor,
              }}
            >
              {` ${span.text} `}
            </RNText>
          );
        }
        if (span.kind === "link") {
          return (
            <RNText
              key={key}
              onPress={props.onLinkPress ? () => props.onLinkPress?.(span.href) : undefined}
              style={{
                color: props.textStyle.linkColor,
                textDecorationLine: "underline",
              }}
            >
              {span.text}
            </RNText>
          );
        }
        if (span.kind === "bold") {
          return (
            <RNText
              key={key}
              style={{
                fontFamily: props.textStyle.boldFontFamily,
                fontWeight: "600",
                color: props.textStyle.strongColor,
              }}
            >
              {span.text}
            </RNText>
          );
        }
        if (span.kind === "italic") {
          return (
            <RNText key={key} style={{ fontStyle: "italic" }}>
              {span.text}
            </RNText>
          );
        }
        if (span.kind === "strike") {
          return (
            <RNText key={key} style={{ textDecorationLine: "line-through" }}>
              {span.text}
            </RNText>
          );
        }
        return span.text;
      })}
    </RNText>
  );
}

export function MarkdownTableGrid(props: {
  readonly table: ParsedMarkdownTable;
  readonly textStyle: SelectableMarkdownTextProps["textStyle"];
  readonly containerWidth: number;
  readonly spacious?: boolean;
  readonly onLinkPress?: ((href: string) => void) | undefined;
}) {
  const cellHorizontalPadding = props.spacious ? 14 : 12;
  const cellVerticalPadding = props.spacious ? 10 : 8;
  const columnWidths = computeTableColumnWidths(props.table, {
    containerWidth: props.containerWidth,
    fontSize: props.textStyle.fontSize,
    minColumnWidth: props.spacious ? 96 : 80,
    maxColumnWidth: props.spacious ? 300 : 220,
    cellHorizontalPadding,
  });
  const totalWidth = columnWidths.reduce((sum, width) => sum + width, 0);
  const keyedColumns = withOccurrenceKeys(props.table.headers, (header) => header).map(
    (entry, index) => ({
      ...entry,
      width: columnWidths[index],
      alignment: props.table.alignments[index] ?? "left",
      isLast: index === props.table.headers.length - 1,
      columnIndex: index,
    }),
  );
  const keyedRows = withOccurrenceKeys(props.table.rows, (row) => row.join("\u001f"));

  return (
    <View style={{ minWidth: "100%", width: Math.max(totalWidth, props.containerWidth) }}>
      <View
        className="flex-row bg-subtle"
        style={{
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: props.textStyle.dividerColor,
        }}
      >
        {keyedColumns.map((column) => (
          <View
            key={`h:${column.key}`}
            style={{
              width: column.width,
              paddingHorizontal: cellHorizontalPadding,
              paddingVertical: cellVerticalPadding,
              borderRightWidth: column.isLast ? 0 : StyleSheet.hairlineWidth,
              borderRightColor: props.textStyle.dividerColor,
            }}
          >
            <TableCellContent
              cell={column.item}
              header
              alignment={column.alignment}
              textStyle={props.textStyle}
              onLinkPress={props.onLinkPress}
            />
          </View>
        ))}
      </View>
      {keyedRows.map((rowEntry, rowIndex) => (
        <View
          key={`r:${rowEntry.key}`}
          className={cn("flex-row", rowIndex % 2 === 1 && "bg-subtle/40")}
          style={{
            borderBottomWidth: rowIndex < keyedRows.length - 1 ? StyleSheet.hairlineWidth : 0,
            borderBottomColor: props.textStyle.dividerColor,
          }}
        >
          {keyedColumns.map((column) => (
            <View
              key={`c:${rowEntry.key}:${column.key}`}
              style={{
                width: column.width,
                paddingHorizontal: cellHorizontalPadding,
                paddingVertical: cellVerticalPadding,
                borderRightWidth: column.isLast ? 0 : StyleSheet.hairlineWidth,
                borderRightColor: props.textStyle.dividerColor,
              }}
            >
              <TableCellContent
                cell={rowEntry.item[column.columnIndex] ?? ""}
                alignment={column.alignment}
                textStyle={props.textStyle}
                onLinkPress={props.onLinkPress}
              />
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

function FallbackInlineMarkdownTable(props: {
  readonly table: ParsedMarkdownTable;
  readonly textStyle: SelectableMarkdownTextProps["textStyle"];
  readonly onLinkPress?: ((href: string) => void) | undefined;
}) {
  const gt = useGT();
  const [containerWidth, setContainerWidth] = useState(0);
  const copyLabel = gt({ context: "verb, copies table markdown" })`Copy`;
  return (
    <View
      onLayout={(event) => {
        const nextWidth = Math.floor(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== containerWidth) setContainerWidth(nextWidth);
      }}
      testID="markdown-table-card"
      className="my-2 w-full overflow-hidden rounded-xl border border-border bg-screen"
    >
      <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-subtle/70 px-3 py-1.5">
        <RNText
          style={{
            color: props.textStyle.mutedColor,
            fontFamily: props.textStyle.fontFamily,
            fontSize: 12,
          }}
          numberOfLines={1}
        >
          {gt`Table · ${{ rows: props.table.rows.length }}×${{ cols: props.table.headers.length }}`}
        </RNText>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={copyLabel}
          hitSlop={6}
          onPress={() => copyTextWithHaptic(props.table.rawMarkdown, { target: "markdown table" })}
          className="min-h-[28px] flex-row items-center gap-1 rounded-md px-2 py-1 active:bg-subtle-strong"
        >
          <RNText
            style={{
              color: props.textStyle.mutedColor,
              fontFamily: props.textStyle.fontFamily,
              fontSize: 12,
            }}
          >
            {copyLabel}
          </RNText>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator
        contentContainerStyle={{ minWidth: "100%" }}
      >
        <MarkdownTableGrid
          table={props.table}
          textStyle={props.textStyle}
          containerWidth={containerWidth}
          onLinkPress={props.onLinkPress}
        />
      </ScrollView>
    </View>
  );
}

type EnrichedRenderSegment<T> =
  | ResolvedNativeMarkdownSegment<T>
  | { readonly kind: "table"; readonly table: ParsedMarkdownTable };

function expandSegmentsWithTables<T>(
  segments: ReadonlyArray<ResolvedNativeMarkdownSegment<T>>,
  sourceMarkdown: string,
): ReadonlyArray<EnrichedRenderSegment<T>> | null {
  if (!sourceMarkdown.includes("|") || !sourceMarkdown.includes("-")) {
    return null;
  }
  let foundTable = false;
  const expanded: EnrichedRenderSegment<T>[] = [];
  for (const segment of segments) {
    if (segment.kind !== "markdown") {
      expanded.push(segment);
      continue;
    }
    const parts = splitMarkdownTables(segment.markdown, segment.taskIndexOffset);
    if (parts.some((part) => part.kind === "table")) {
      foundTable = true;
    }
    for (const part of parts) {
      expanded.push(part);
    }
  }
  if (!foundTable) return null;
  const definitions = markdownReferenceDefinitions(sourceMarkdown);
  if (definitions.length === 0) return expanded;
  return expanded.map((segment) =>
    segment.kind === "markdown"
      ? { ...segment, markdown: withReferenceDefinitions(segment.markdown, definitions) }
      : segment,
  );
}

/** Stable keys by occurrence, so streaming appends never remount earlier images, tables, or chunks. */
function keyedSegments<T>(
  segments: ReadonlyArray<EnrichedRenderSegment<T>>,
): ReadonlyArray<{ readonly key: string; readonly segment: EnrichedRenderSegment<T> }> {
  const imageOccurrences = new Map<string, number>();
  let markdownIndex = 0;
  let tableIndex = 0;
  return segments.map((segment) => {
    if (segment.kind === "markdown") {
      const key = `markdown:${markdownIndex}`;
      markdownIndex += 1;
      return { key, segment };
    }
    if (segment.kind === "table") {
      const key = `table:${tableIndex}`;
      tableIndex += 1;
      return { key, segment };
    }
    const occurrence = imageOccurrences.get(segment.href) ?? 0;
    imageOccurrences.set(segment.href, occurrence + 1);
    return { key: `image:${segment.href}:${occurrence}`, segment };
  });
}

/**
 * Standalone images and GFM tables render as React views in the same column instead of native
 * slots. On Android the library positions those slots with StaticLayout while its text uses
 * AppCompatTextView, and the two disagree in height on some devices, sliding every image out of
 * place. Tables get a full-width card with copy and fullscreen-sheet actions.
 */
function EnrichedMarkdownSegments(props: {
  readonly segments: ReadonlyArray<EnrichedRenderSegment<ReactElement>>;
  readonly fallbackMarkdown: string;
  readonly shared: EnrichedMarkdownSegmentShared;
  readonly renderTable?: (
    table: ParsedMarkdownTable,
    onLinkPress: ((href: string) => void) | undefined,
  ) => ReactElement;
}) {
  const only = props.segments.length === 1 ? props.segments[0] : undefined;
  if (props.segments.length === 0 || only?.kind === "markdown") {
    return (
      <EnrichedMarkdownSegment
        markdown={only?.kind === "markdown" ? only.markdown : props.fallbackMarkdown}
        taskIndexOffset={only?.kind === "markdown" ? only.taskIndexOffset : 0}
        shared={props.shared}
      />
    );
  }
  return (
    <>
      {keyedSegments(props.segments).map(({ key, segment }, index) => {
        if (segment.kind === "markdown") {
          return (
            <EnrichedMarkdownSegment
              key={key}
              markdown={segment.markdown}
              taskIndexOffset={segment.taskIndexOffset}
              shared={props.shared}
            />
          );
        }
        if (segment.kind === "table") {
          const tableOnLinkPress =
            props.shared.props.onLinkPress || props.shared.props.onImagePress
              ? props.shared.onLinkPress
              : undefined;
          return props.renderTable ? (
            <View key={key} style={{ width: "100%" }}>
              {props.renderTable(segment.table, tableOnLinkPress)}
            </View>
          ) : (
            <FallbackInlineMarkdownTable
              key={key}
              table={segment.table}
              textStyle={props.shared.props.textStyle}
              onLinkPress={tableOnLinkPress}
            />
          );
        }
        const previous = props.segments[index - 1];
        const next = props.segments[index + 1];
        // Matches Enriched's own rhythm: paragraph marginBottom 8, image marginBottom 16, no trailing margin.
        return (
          <View
            key={key}
            style={{
              marginTop: previous?.kind === "markdown" ? 8 : 0,
              marginBottom: next === undefined ? 0 : 16,
            }}
          >
            {segment.image}
          </View>
        );
      })}
    </>
  );
}

export function MobileEnrichedMarkdownText(
  props: SelectableMarkdownTextProps & {
    readonly renderTable?: (
      table: ParsedMarkdownTable,
      onLinkPress: ((href: string) => void) | undefined,
    ) => ReactElement;
  },
) {
  const t = useUiTranslation();

  const { renderImage, resolveImageSource, fileEmbedLabel, windowsDrivePaths } = props;
  const bookmark = useBookmarkContext(MobileBookmarkSelection);
  const gt = useGT();
  const { themeAppearance, mathRenderingEnabled } = useAppearancePreferences();
  const mathEnabled = mathRenderingEnabled && !props.userMessage;
  // The library fills in {n}, {content} and {speech} itself when VoiceOver or TalkBack speaks.
  const accessibilityLabels = useMemo<AccessibilityLabels>(
    () => ({
      list: {
        bulletPoint: gt`Bullet point`,
        nestedBulletPoint: gt`Nested bullet point`,
        orderedItem: gt`List item ${{ n: "{n}" }}`,
        nestedOrderedItem: gt`Nested list item ${{ n: "{n}" }}`,
      },
      blockquote: { quote: gt`Blockquote`, nestedQuote: gt`Nested blockquote` },
      table: { row: gt`Row ${{ n: "{n}" }}: ${{ content: "{content}" }}` },
      math: { equation: gt`Math: ${{ speech: "{speech}" }}` },
      codeBlock: { wrap: gt`Wrap lines`, unwrap: gt`Disable line wrap` },
      rotor: {
        headings: gt({ context: "screen reader rotor category" })`Headings`,
        links: gt({ context: "screen reader rotor category" })`Links`,
        images: gt({ context: "screen reader rotor category" })`Images`,
      },
    }),
    [gt],
  );
  // The library's built-in selection menu items default to English labels.
  const selectionMenuConfig = useMemo<TextSelectionMenuConfig>(
    () => ({
      copy: { label: t("Copy") },
      copyAsMarkdown: { label: t("Copy as Markdown") },
      copyImageUrl: {
        label: t("Copy image URL"),
        pluralLabels: { other: gt`Copy ${{ count: "{count}" }} Image URLs` },
      },
    }),
    [gt, t],
  );
  const markdownSource = useMemo(
    () =>
      props.userMessage === true
        ? rewriteLeadingSlashSkillForMarkdown(props.markdown, props.skills)
        : props.markdown,
    [props.markdown, props.skills, props.userMessage],
  );
  const { markdown, fileHrefs } = useMemo(
    () =>
      nativeMarkdown(markdownSource, {
        fileLink: inlineCodeFileLinkRegexFor(windowsDrivePaths),
        math: mathEnabled,
        fileEmbedLabel,
      }),
    [markdownSource, fileEmbedLabel, mathEnabled, windowsDrivePaths],
  );
  const textLinkRegex = useMemo(
    () => enrichedTextLinkRegex(props.skills, props.models),
    [props.skills, props.models],
  );
  const [activeMenu, setActiveMenu] = useState<{
    url: string;
    menu: NonNullable<ReturnType<NonNullable<typeof props.fileContextMenu>>>;
  } | null>(null);
  const { onFileContextMenuAction } = props;
  const onLinkPress = (url: string) => {
    const model = enrichedModelReference(url, props.models);
    if (model) {
      Dialog.alert(model.label, enrichedModelDetails(model));
      return;
    }
    (fileHrefs.has(url) ? (props.onImagePress ?? props.onLinkPress) : props.onLinkPress)?.(url);
  };
  const modelContextMenu = (url: string) => {
    const model = enrichedModelReference(url, props.models);
    return model
      ? {
          title: model.label,
          actions: [
            { id: "enriched-copy-link", title: gt`Copy model reference` },
            { id: "enriched-share-link", title: gt`Share model reference` },
          ],
        }
      : undefined;
  };
  const performMenuAction = (url: string, actionId: string) => {
    const clipboardUrl = parseLeadingSlashSkillHref(url) ?? url;
    if (actionId === "enriched-open-link") onLinkPress(url);
    else if (actionId === "enriched-copy-link") copyTextWithHaptic(clipboardUrl);
    else if (actionId === "enriched-share-link") void Share.share({ message: clipboardUrl });
    else onFileContextMenuAction?.(url, actionId);
  };
  const contextClipboardFragment = useMemo(
    () => decodeComposerContextFragment(props.contextClipboardFragment),
    [props.contextClipboardFragment],
  );
  const rewriteCopiedClipboard = (text: string) => {
    if (contextClipboardFragment) {
      void writeComposerContextClipboard(text, contextClipboardFragment).catch(() => {});
    } else {
      void writePlainClipboardText(text).catch(() => {});
    }
  };
  const onSelectionCopy = (event: SelectionCopyEvent) => {
    notifyClipboardWriteStart();
    if (contextClipboardFragment) {
      writeCopiedSelectionComposerContext(
        event,
        contextClipboardFragment,
        attachComposerContextClipboard,
        rewriteCopiedClipboard,
      );
      return;
    }
    if (event.format === "imageUrls") return;
    const restored = restoreLeadingSlashSkillLinks(event.text);
    if (restored !== event.text) rewriteCopiedClipboard(restored);
  };
  const { fontScale } = useWindowDimensions();
  const baseMarkdownStyle = useMemo(() => {
    const style = enrichedStyle(props.textStyle, themeAppearance === "dark", fontScale);
    return {
      ...style,
      paragraph: props.textAlign
        ? { ...style.paragraph, textAlign: props.textAlign }
        : style.paragraph,
    };
  }, [props.textStyle, props.textAlign, themeAppearance, fontScale]);
  const baseLayoutStyleKey = [
    props.textStyle.fontFamily,
    props.textStyle.headingFontFamily,
    props.textStyle.boldFontFamily,
    props.textStyle.monoFontFamily,
    props.textStyle.fontSize,
    props.textStyle.lineHeight,
    props.textStyle.headingFontSizes?.join(",") ?? "",
    props.textAlign ?? "",
    props.writingDirection ?? "",
    fontScale,
    mathEnabled ? 1 : 0,
    props.preserveSoftBreaks ? 1 : 0,
    textLinkRegex?.source ?? "",
  ].join("|");
  // The code renderer reads only the base style, so it stays the same function across link changes.
  const renderers = {
    image: renderImage
      ? (block: MarkdownImageBlock) => {
          const element = renderImage({
            href: block.url,
            alt: block.altText || null,
            title: block.title || null,
          });
          return isValidElement(element) ? element : undefined;
        }
      : undefined,
    code: (block: MarkdownCodeBlock) =>
      codeBlockElement(
        block,
        props.textStyle,
        baseMarkdownStyle,
        mathEnabled,
        themeAppearance,
        accessibilityLabels,
        props.onCiteFormula,
        gt`Cite formula`,
        selectionMenuConfig,
      ),
  };
  const resolveNativeImageSource = useRetryingImageSource(resolveImageSource);
  // Callers may pass a fresh renderer closure on every render; splitting only needs to know one exists.
  const hasImageRenderer = renderImage !== undefined;
  const splitSegments = useMemo(
    () => (hasImageRenderer ? splitNativeMarkdownImages(markdown) : null),
    [markdown, hasImageRenderer],
  );
  const imageSegments = useMemo(
    () =>
      splitSegments
        ? resolveNativeMarkdownSegments(splitSegments, (image) => {
            const element = renderImage?.(image);
            return isValidElement(element) ? element : null;
          })
        : null,
    [splitSegments, renderImage],
  );
  const segments = useMemo<ReadonlyArray<EnrichedRenderSegment<ReactElement>> | null>(() => {
    const base: ReadonlyArray<ResolvedNativeMarkdownSegment<ReactElement>> = imageSegments ?? [
      { kind: "markdown", markdown, taskIndexOffset: 0 },
    ];
    return expandSegmentsWithTables(base, markdown) ?? imageSegments;
  }, [imageSegments, markdown]);
  const renderMarkdown = (openAndroidMenu?: () => void) => {
    const onLinkLongPress =
      Platform.OS === "android" && props.fileContextMenu
        ? ({ url }: { url: string }) => {
            const menu = modelContextMenu(url) ??
              props.fileContextMenu?.(url) ?? {
                title: parseLeadingSlashSkillHref(url) ?? url,
                actions: [
                  { id: "enriched-open-link", title: t("Open link") },
                  { id: "enriched-copy-link", title: t("Copy link") },
                ],
              };
            setActiveMenu({ url, menu });
            openAndroidMenu?.();
          }
        : undefined;
    const shared: EnrichedMarkdownSegmentShared = {
      props,
      fileHrefs,
      textLinkRegex,
      baseMarkdownStyle,
      baseLayoutStyleKey,
      renderers,
      resolveImageSource: resolveNativeImageSource,
      accessibilityLabels,
      selectionMenuConfig,
      copyLinksAs: contextClipboardFragment ? "markdown" : undefined,
      contextMenuItems:
        props.onCopyThought || props.onCiteText || bookmark
          ? [
              ...(props.onCopyThought
                ? [{ text: gt`Copy thought`, icon: "doc.on.doc", onPress: props.onCopyThought }]
                : []),
              ...(bookmark
                ? [
                    {
                      text: gt`Bookmark`,
                      icon: "bookmark",
                      onPress: ({ text }: { text: string }) => bookmark(text),
                    },
                  ]
                : []),
              ...(props.onCiteText
                ? [
                    {
                      text: gt({ context: "verb, quote selected text" })`Cite`,
                      icon: "quote.bubble",
                      onPress: ({ text }: { text: string }) => props.onCiteText?.(text),
                    },
                  ]
                : []),
            ]
          : undefined,
      onSelectionCopy,
      onLinkPress,
      onLinkLongPress,
      onImagePress:
        props.onImagePress || props.onLinkPress
          ? (url) => (props.onImagePress ?? props.onLinkPress)?.(url)
          : undefined,
      modelContextMenu,
      performMenuAction,
      mathRenderingEnabled: mathEnabled,
    };

    return (
      <View
        style={{
          flexShrink: 1,
          minWidth: 0,
          marginTop: props.marginTop,
          marginBottom: props.marginBottom,
        }}
      >
        {segments ? (
          <EnrichedMarkdownSegments
            segments={segments}
            fallbackMarkdown={markdown}
            shared={shared}
            renderTable={props.renderTable}
          />
        ) : (
          <EnrichedMarkdownSegment markdown={markdown} taskIndexOffset={0} shared={shared} />
        )}
      </View>
    );
  };

  return Platform.OS === "android" && props.fileContextMenu ? (
    <Menu
      shouldOpenOnLongPress
      title={activeMenu?.menu.title}
      actions={
        activeMenu?.menu.actions.map((action) => ({
          id: action.id,
          title: action.title,
          attributes: { disabled: action.disabled },
        })) ?? []
      }
      onPressAction={({ nativeEvent }) => {
        if (activeMenu) performMenuAction(activeMenu.url, nativeEvent.event);
      }}
      style={{ flexShrink: 1, minWidth: 0 }}
    >
      <MarkdownMenuAnchor renderMarkdown={renderMarkdown} />
    </Menu>
  ) : (
    renderMarkdown()
  );
}

function MarkdownMenuAnchor(props: {
  readonly renderMarkdown: (openMenu?: () => void) => ReactNode;
  readonly onLongPress?: () => void;
}) {
  return props.renderMarkdown(props.onLongPress);
}
