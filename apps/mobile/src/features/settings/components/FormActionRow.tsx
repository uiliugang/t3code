import type { ReactNode } from "react";
import { View } from "react-native";

/** A form's primary actions: two equally wide slots sharing one baseline and height. */
export function FormActionRow({ children }: { readonly children: ReactNode }) {
  return <View className="flex-row items-stretch gap-3">{children}</View>;
}

export function FormAction({ children }: { readonly children: ReactNode }) {
  return <View className="flex-1 justify-center">{children}</View>;
}
