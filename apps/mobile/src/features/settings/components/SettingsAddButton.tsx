import { Pressable, View } from "react-native";
import { SymbolView } from "../../../components/ui/AppSymbol";

export function SettingsAddButton(props: {
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      {...props}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      className="size-[44px] items-center justify-center active:opacity-70"
    >
      <View
        className={`size-8 items-center justify-center rounded-full ${props.disabled ? "bg-subtle-strong" : "bg-primary"}`}
      >
        <SymbolView
          name="plus"
          size={18}
          tintColorClassName={props.disabled ? "accent-icon-subtle" : "accent-primary-foreground"}
        />
      </View>
    </Pressable>
  );
}
