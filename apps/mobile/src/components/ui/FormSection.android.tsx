import { View } from "react-native";

import { ANDROID_SHAPE } from "../../lib/designTokens";
import { AppText as Text, AppTextInput as TextInput } from "./AppText";
import type { FormFieldProps, FormSectionProps } from "./FormSection.types";
export type { FormFieldProps, FormSectionProps } from "./FormSection.types";

export function FormSection(props: FormSectionProps) {
  return (
    <View className="gap-3 bg-card p-4" style={{ borderRadius: ANDROID_SHAPE.large }}>
      <Text className="text-base font-t3-medium text-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

export function FormField({ label, ...props }: FormFieldProps) {
  return (
    <>
      {label ? <Text className="text-sm text-foreground-secondary">{label}</Text> : null}
      <TextInput {...props} className="rounded-xl bg-sheet-solid" />
    </>
  );
}
