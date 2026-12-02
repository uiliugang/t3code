import { View } from "react-native";

import { AppTextInput as TextInput } from "./AppText";
import { Eyebrow } from "./Eyebrow";
import type { FormFieldProps, FormSectionProps } from "./FormSection.types";
export type { FormFieldProps, FormSectionProps } from "./FormSection.types";

export function FormSection(props: FormSectionProps) {
  return (
    <View className="gap-2 rounded-[18px] border border-border bg-card p-4">
      <Eyebrow tone="secondary">{props.title}</Eyebrow>
      {props.children}
    </View>
  );
}

export function FormField({ label: _label, ...props }: FormFieldProps) {
  return <TextInput {...props} className="rounded-[18px]" />;
}
