import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  BackHandler,
  Pressable,
  ScrollView,
  type TextInputInstance,
  useWindowDimensions,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { filterAndroidScopeOptions } from "../../features/home/android-environment-picker";
import { cn } from "../../lib/cn";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import { AndroidSheetGrabber } from "./AndroidSheetGrabber.android";
import { AppBar } from "./AppBar";
import { AppText } from "./AppText";
import { BottomSheetContext } from "./BottomSheetContext";
import { ROW_MIN_HEIGHT } from "./listMetrics.android";
import { OverlayPortal } from "./OverlayPortal";
import { RadioIndicator } from "./RadioIndicator.android";
import { SearchField } from "./SearchField";

export interface AndroidSearchableScopeOption {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly selected: boolean;
  readonly muted?: boolean;
  readonly disabled?: boolean;
}

export function AndroidSearchableScopeSheet(props: {
  readonly title: string;
  readonly searchPlaceholder: string;
  readonly searchAccessibilityLabel: string;
  readonly emptyTitle?: string;
  readonly options: readonly AndroidSearchableScopeOption[];
  readonly onSelect: (id: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const inputRef = useRef<TextInputInstance | null>(null);
  const [query, setQuery] = useState("");
  const filtered = filterAndroidScopeOptions(props.options, query);
  const emptyTitle = props.emptyTitle ?? gt`No results`;
  const maxHeight = windowHeight * 0.85;

  const handleBack = useEffectEvent(() => {
    props.onClose();
    return true;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Android hardware back while this overlay sheet is open
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => handleBack());
    return () => subscription.remove();
  }, []);

  return (
    <OverlayPortal>
      <View className="flex-1 justify-end">
        <Pressable
          accessible={false}
          className="absolute inset-0 bg-backdrop"
          onPress={props.onClose}
        />
        <KeyboardAvoidingView behavior="padding" style={{ maxHeight }}>
          <View
            collapsable={false}
            className="overflow-hidden bg-header"
            style={{
              maxHeight,
              borderTopLeftRadius: ANDROID_SHAPE.extraLarge,
              borderTopRightRadius: ANDROID_SHAPE.extraLarge,
            }}
          >
            <BottomSheetContext value>
              <AppBar sheet title={props.title} onClose={props.onClose} />
              <View className="flex-row items-center px-4 pb-3 pt-2">
                <SearchField
                  inputRef={inputRef}
                  autoFocus={false}
                  accessibilityLabel={props.searchAccessibilityLabel}
                  clearAccessibilityLabel={gt`Clear search`}
                  placeholder={props.searchPlaceholder}
                  value={query}
                  onChangeText={setQuery}
                />
              </View>
              <ScrollView
                className="shrink grow-0"
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{
                  paddingHorizontal: 16,
                  paddingBottom: Math.max(insets.bottom, 16) + 8,
                  gap: 4,
                }}
              >
                {filtered.length === 0 ? (
                  <View className="items-center px-4 py-10">
                    <AppText className="text-center text-sm text-foreground-muted">
                      {emptyTitle}
                    </AppText>
                  </View>
                ) : (
                  filtered.map((option) => (
                    <Pressable
                      key={option.id}
                      disabled={option.disabled}
                      accessibilityRole="radio"
                      accessibilityLabel={
                        option.subtitle ? `${option.title}, ${option.subtitle}` : option.title
                      }
                      accessibilityState={{ checked: option.selected, disabled: option.disabled }}
                      onPress={() => {
                        props.onSelect(option.id);
                        props.onClose();
                      }}
                      className={cn(
                        "flex-row items-center gap-3 px-4 py-2 active:opacity-70",
                        option.selected ? "bg-thread-selected" : "bg-transparent",
                        option.disabled && "opacity-45",
                      )}
                      style={{
                        minHeight: ROW_MIN_HEIGHT.item,
                        borderRadius: ANDROID_SHAPE.medium,
                      }}
                    >
                      <View className="min-w-0 flex-1 gap-0.5">
                        <AppText
                          className={cn(
                            "text-base",
                            option.selected
                              ? "font-t3-medium text-thread-selected-foreground"
                              : option.muted
                                ? "text-foreground-muted"
                                : "text-foreground",
                          )}
                          numberOfLines={1}
                        >
                          {option.title}
                        </AppText>
                        {option.subtitle ? (
                          <AppText
                            className={cn(
                              "text-xs",
                              option.selected
                                ? "text-thread-selected-foreground-muted"
                                : "text-foreground-muted",
                            )}
                            numberOfLines={1}
                          >
                            {option.subtitle}
                          </AppText>
                        ) : null}
                      </View>
                      <RadioIndicator selected={option.selected} />
                    </Pressable>
                  ))
                )}
              </ScrollView>
              <AndroidSheetGrabber />
            </BottomSheetContext>
          </View>
        </KeyboardAvoidingView>
      </View>
    </OverlayPortal>
  );
}
