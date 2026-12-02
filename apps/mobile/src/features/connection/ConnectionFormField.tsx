import { View } from "react-native";

import { AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { Eyebrow } from "../../components/ui/Eyebrow";
import { cn } from "../../lib/cn";

type ConnectionFormFieldProps = Omit<AppTextInputProps, "accessibilityLabel" | "className"> & {
  readonly label: string;
  readonly className?: string;
};

export function ConnectionFormField({ label, className, ...inputProps }: ConnectionFormFieldProps) {
  return (
    <View collapsable={false} className={cn("gap-1.5", className)}>
      <Eyebrow accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {label}
      </Eyebrow>
      <AppTextInput
        {...inputProps}
        accessibilityLabel={label}
        className="rounded-[14px] px-4 py-3.5"
      />
    </View>
  );
}
