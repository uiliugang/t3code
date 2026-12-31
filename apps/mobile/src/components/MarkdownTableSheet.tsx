import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Platform, Pressable, ScrollView, View, type LayoutChangeEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import {
  MarkdownTableGrid,
  serializeMarkdownTableToCsv,
  type ParsedMarkdownTable,
} from "../native/EnrichedMarkdownText";
import type { NativeMarkdownTextStyle } from "../native/SelectableMarkdownText.types";
import { SymbolView } from "./ui/AppSymbol";
import { AppText as Text } from "./ui/AppText";
import { Sheet } from "./ui/Sheet";

const COPY_FEEDBACK_MS = 1400;

export function InlineMarkdownTable(props: {
  readonly table: ParsedMarkdownTable;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onLinkPress?: ((href: string) => void) | undefined;
  readonly onExpand: (table: ParsedMarkdownTable) => void;
}) {
  const gt = useGT();
  const [containerWidth, setContainerWidth] = useState(0);
  const [copied, setCopied] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears temporary copied confirmation after a short timer
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleLayout = (event: LayoutChangeEvent) => {
    const nextWidth = Math.floor(event.nativeEvent.layout.width);
    if (nextWidth > 0 && nextWidth !== containerWidth) {
      setContainerWidth(nextWidth);
    }
  };

  const handleCopy = () => {
    copyTextWithHaptic(props.table.rawMarkdown, { target: "markdown table" });
    setCopied(true);
  };

  const copyLabel = copied
    ? gt({ context: "feedback, table copied" })`Copied`
    : gt({ context: "verb, copies table markdown" })`Copy`;
  const expandLabel = gt({ context: "verb, opens table in full view" })`Expand`;

  return (
    <View
      onLayout={handleLayout}
      testID="markdown-table-card"
      className="my-2 w-full overflow-hidden rounded-xl border border-border bg-screen"
    >
      <View className="flex-row items-center justify-between gap-2 border-b border-border-subtle bg-subtle/70 px-3 py-1.5">
        <Text
          className="min-w-0 shrink text-xs font-t3-medium text-foreground-muted"
          numberOfLines={1}
        >
          {gt`Table · ${{ rows: props.table.rows.length }}×${{ cols: props.table.headers.length }}`}
        </Text>
        <View className="shrink-0 flex-row items-center gap-1">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={copyLabel}
            hitSlop={6}
            onPress={handleCopy}
            className="min-h-[28px] flex-row items-center gap-1 rounded-md px-2 py-1 active:bg-subtle-strong"
          >
            <SymbolView
              name={copied ? "checkmark" : "doc.on.doc"}
              size={13}
              tintColorClassName={copied ? "accent-foreground" : "accent-icon-muted"}
              type="monochrome"
            />
            <Text className="text-xs font-t3-medium text-foreground-muted">{copyLabel}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expandLabel}
            hitSlop={6}
            onPress={() => props.onExpand(props.table)}
            className="min-h-[28px] flex-row items-center gap-1 rounded-md px-2 py-1 active:bg-subtle-strong"
          >
            <SymbolView
              name="arrow.up.left.and.arrow.down.right"
              size={13}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            <Text className="text-xs font-t3-medium text-foreground-muted">{expandLabel}</Text>
          </Pressable>
        </View>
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

export function MarkdownTableSheet(props: {
  readonly table: ParsedMarkdownTable;
  readonly textStyle: NativeMarkdownTextStyle;
  readonly onLinkPress?: ((href: string) => void) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [viewportWidth, setViewportWidth] = useState(0);
  const [copiedFormat, setCopiedFormat] = useState<"markdown" | "csv" | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears temporary copied confirmation after a short timer
  useEffect(() => {
    if (copiedFormat === null) return;
    const timer = setTimeout(() => setCopiedFormat(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copiedFormat]);

  const handleCopyMarkdown = () => {
    copyTextWithHaptic(props.table.rawMarkdown, { target: "markdown table" });
    setCopiedFormat("markdown");
  };

  const handleCopyCsv = () => {
    copyTextWithHaptic(serializeMarkdownTableToCsv(props.table), { target: "csv table" });
    setCopiedFormat("csv");
  };

  const markdownLabel =
    copiedFormat === "markdown"
      ? gt({ context: "feedback, table copied" })`Copied`
      : gt`Copy Markdown`;
  const csvLabel =
    copiedFormat === "csv" ? gt({ context: "feedback, table copied" })`Copied` : gt`Copy CSV`;

  return (
    <Sheet
      title={gt({ context: "expanded markdown table sheet title" })`Table`}
      fullHeight
      onClose={props.onClose}
    >
      <View className="flex-1 bg-screen">
        <View className="flex-row flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-subtle/70 px-4 py-2.5">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            {gt`${{ rows: props.table.rows.length }}×${{ cols: props.table.headers.length }}`}
          </Text>
          <View className="flex-row items-center gap-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={markdownLabel}
              onPress={handleCopyMarkdown}
              className="min-h-[44px] justify-center active:opacity-75 android:min-h-[48px]"
            >
              <View className="h-9 flex-row items-center gap-1.5 rounded-lg bg-foreground px-3">
                <SymbolView
                  name={copiedFormat === "markdown" ? "checkmark" : "doc.on.doc"}
                  size={13}
                  tintColorClassName="accent-screen"
                  type="monochrome"
                />
                <Text className="text-xs font-t3-semibold text-screen">{markdownLabel}</Text>
              </View>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={csvLabel}
              onPress={handleCopyCsv}
              className="min-h-[44px] justify-center active:opacity-75 android:min-h-[48px]"
            >
              <View className="h-9 flex-row items-center gap-1.5 rounded-lg border border-border bg-screen px-3">
                <SymbolView
                  name={copiedFormat === "csv" ? "checkmark" : "doc.on.doc"}
                  size={13}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
                <Text className="text-xs font-t3-medium text-foreground">{csvLabel}</Text>
              </View>
            </Pressable>
          </View>
        </View>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
          contentContainerStyle={{
            padding: 16,
            paddingBottom: Math.max(24, insets.bottom + 16),
          }}
          onLayout={(event) => {
            const innerWidth = Math.max(0, Math.floor(event.nativeEvent.layout.width - 32));
            if (innerWidth > 0 && innerWidth !== viewportWidth) {
              setViewportWidth(innerWidth);
            }
          }}
        >
          <View className="w-full overflow-hidden rounded-xl border border-border bg-screen">
            <ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator
              contentContainerStyle={{ minWidth: "100%" }}
            >
              <MarkdownTableGrid
                table={props.table}
                textStyle={props.textStyle}
                containerWidth={viewportWidth}
                spacious
                onLinkPress={props.onLinkPress}
              />
            </ScrollView>
          </View>
        </ScrollView>
      </View>
    </Sheet>
  );
}
