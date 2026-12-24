import type { TagId } from "@t3tools/contracts";
import { useUiTranslation } from "../lib/useUiTranslation";
import { Pressable, type StyleProp, type ViewStyle } from "react-native";

import { cn } from "../lib/cn";
import { AppText } from "./ui/AppText";
import { SymbolView } from "./ui/AppSymbol";

export function NewThreadButton(props: {
  readonly onPress: () => void;
  readonly initialTagFilter?: TagId | null;
  readonly onOpenWithTag?: (tagId: TagId | null) => void;
  readonly accessibilityLabel?: string;
  readonly extended?: boolean;
  readonly expanded?: boolean;
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const t = useUiTranslation();

  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel ?? t("New thread")}
      accessibilityRole="button"
      onPress={() => {
        if (props.onOpenWithTag) {
          props.onOpenWithTag(props.initialTagFilter ?? null);
        } else {
          props.onPress();
        }
      }}
      className={cn(
        "items-center justify-center bg-primary shadow-lg active:opacity-70",
        props.extended
          ? "h-[56px] flex-row gap-[8px] rounded-[16px] px-[16px]"
          : "size-[80px] rounded-[20px]",
        props.className,
      )}
      style={props.style}
    >
      <SymbolView
        name="square.and.pencil"
        size={props.extended ? 24 : 28}
        tintColorClassName="accent-primary-foreground"
        type="monochrome"
      />
      {props.extended && props.expanded !== false ? (
        <AppText className="text-[16px] font-t3-medium text-primary-foreground">
          {t("New thread")}
        </AppText>
      ) : null}
    </Pressable>
  );
}
